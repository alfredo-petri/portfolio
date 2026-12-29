# 005 — Site público

**Aprovação pendente de revisão final.** Etapa P4: Home, Sobre, Experiência, Projetos, Blog, Contato, mídia no R2, SEO e navegação por ID entre idiomas. Base: `main` em `61d4b95e`. Esta spec não autoriza implementação, merge, publicação de conteúdo, deploy, DNS, bucket nem credencial.

**Bibliotecas lidas nas tags:** [Scriptum v0.7.0](https://github.com/alfredo-petri/scriptum/tree/v0.7.0/docs) e [Morpheus v0.9.0](https://github.com/alfredo-petri/morpheus/tree/v0.9.0/docs). Onde um guia interno discorda da tag, vale a tag ([divergências](#divergências-encontradas)).

O proprietário definiu as [escolhas da P4](#decisões-da-p4). A aprovação final abrange a spec, o plano e as [emendas à spec 004](#emendas-propostas-à-spec-004), incluindo o canal local de leitura entre web e API e o quinto login no banco.

## 1. Contexto, objetivos e limites

### Contexto DDD

| Contexto | Responsabilidade na P4 | Dono do dado |
| --- | --- | --- |
| **Apresentação** | Perfil, experiência e projetos; composição da Home; navegação por idioma | Portfolio, em arquivos versionados |
| **Editorial** | Artigos por idioma, revisão, publicação, categorias e tags | Scriptum, no schema `scriptum` |
| **Mídia** | Arquivo público por chave | Portfolio (`MediaStorage`), em bucket R2 próprio |
| **Contato** | Tela do envio que a P2 e a P3 já implementam | Portfolio, sem mudança de contrato |
| **Aparência** | Direção alpina sobre o Hybrid e os tokens atuais; Morpheus entra na P5 (D5) | Portfolio |

### Objetivos

1. Permitir que engenheiros e gestores avaliem trajetória, projetos e decisões técnicas, em inglês e português.
2. Fazer uma publicação aparecer, mudar e sair do ar sem novo build.
3. Manter o build da Vercel válido a cada merge e respeitar o congelamento do alias no corte da P3.
4. Mostrar apenas conteúdo validado e autorizado para publicação por item e idioma, sem inferir fatos ou autoria nem substituir uma tradução ausente.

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
| RG3 | O alternador é um link com `lang` e `hreflang` na mesma posição ordinal do foco nativo nos dois idiomas, mesmo com menus de tamanhos diferentes (002, CA-10). Com equivalente, leva a ele. Sem equivalente, leva à lista do blog (artigo) ou à Home do outro idioma e diz o destino. Só avisa que falta tradução em página publicada sem equivalente. | banco, navegador |
| RG4 | Perfil, experiência, projetos e configuração do site ficam em `apps/web/content/`, fora de `src/`, validados com Zod no build. Arquivo inválido, ID repetido, slug repetido no mesmo idioma, URL fora de `https:`/`mailto:` ou chave desconhecida falham o build com o caminho do campo. | Node |
| RG5 | Ausência de conteúdo localizado não é erro. Sem os [insumos mínimos](#insumos-para-publicação), a página estática desse idioma não é gerada, fica fora da navegação, sitemap e `hreflang`, e responde `404`. A Home segue RG7, o blog segue a tabela de estados e Contato segue RC1. O build lista as ausências sem publicar texto provisório. | Node |
| RG6 | Toda string de interface nova entra nos dois catálogos tipados. | Node |
| RG7 | As páginas atuais continuam iguais até haver conteúdo: sem ele, a Home mantém o título de hoje. | Node |
| RG8 | A CI não depende de conteúdo pessoal. Uma segunda imagem da web, com conteúdo fictício e o mesmo código, serve aos testes e às medições, e não pode ser publicada ([imagens](#imagem-real-e-imagem-de-teste)). | Node, Docker |

### Home

| ID | Requisito | Teste |
| --- | --- | --- |
| RH1 | Mostrar, nesta ordem e só quando houver conteúdo no idioma: apresentação (`headline` e `introduction`), especialidades, até 3 projetos em destaque, até 3 experiências mais recentes, até 3 últimos artigos e contato. A apresentação não exige `biography` nem especialidades. Sem perfil, manter o título atual e avaliar as demais seções de forma independente. | Node, navegador |
| RH2 | No contêiner, a Home é servida sob demanda para incluir os últimos artigos. Sem artigo no idioma, ou com o canal de conteúdo fora do ar, a seção some e a página responde `200`. | Node, navegador |
| RH3 | Na Vercel, a Home é estática e não tem a seção de artigos. | Node |

### Sobre e Experiência

| ID | Requisito | Teste |
| --- | --- | --- |
| RS1 | Sobre exige perfil com `biography` não vazia. Foto com descrição localizada, especialidades, credenciais e links profissionais autorizados para a página são opcionais. Texto em `prose`, coluna de leitura de até 72 caracteres. | DOM, navegador |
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
| RB1 | A lista mostra só publicações do idioma, 10 por página, com título, resumo e data, da mais nova à mais antiga pelo início do período ativo. Atualizar sem retirar preserva data e posição e muda `updatedAt`. Retirar e republicar inicia novo período nesse idioma: a data da republicação determina a nova posição na lista e no feed. | Node, banco, navegador |
| RB2 | Busca `?q=` no título e no resumo das publicações do idioma, sem diferenciar acento ou caixa, com até 100 caracteres; o excedente é ignorado. Funciona sem JavaScript, por formulário `GET`. | Node, banco, navegador |
| RB3 | Filtros `?category=` e `?tag=` por slug, combináveis entre si e com a busca. A categoria filtra só por ela mesma, sem as filhas. Em cache frio a API resolve os termos públicos do idioma. Se algum não existir ou não estiver em uso, mostrar "sem resultado" sem consultar publicações filtradas. | Node, banco, navegador |
| RB4 | `page` fora de 1–100, não numérica ou além do fim responde `404`. | Node, navegador |
| RB5 | O artigo mostra título, resumo, datas de publicação e de atualização, tempo de leitura (200 palavras por minuto, mínimo 1), categorias, tags e sumário quando houver 3 títulos ou mais. | Node, navegador |
| RB6 | Blocos aceitos: parágrafo, títulos 2 a 4, listas, citação, linha, quebra, código e tabela; imagem entra na P4m (RM4). Marcas negrito, itálico, código e link. Nenhum conteúdo executa script. | Node, navegador |
| RB7 | Código tem idioma, rolagem própria alcançável por teclado e realce com contraste de 4,5:1 nos dois temas. Tabela larga rola dentro da própria região nomeada. | Node, navegador |
| RB8 | Publicar, atualizar ou retirar aparece em até **10 s** para uma requisição nova e em até **70 s** para quem já tinha a página em cache, sem build, deploy ou reinício. | Node, banco, navegador |
| RB9 | Publicado no idioma pedido: `200`, mesmo com slug igual no outro. Só o mesmo `postId` liga traduções, ainda que os slugs sejam diferentes. | Node, banco, navegador |
| RB9b | Ausência local confirmada: `404`. Se houver publicação com esse slug no outro idioma, oferecer o link com título e `lang`, sem afirmar que é o original ou que falta tradução. | Node, banco, navegador |
| RB10 | Um documento que o renderer não reconhece responde `500` só naquele artigo e gera um evento sem slug nem conteúdo. | Node, navegador |
| RB11 | Há no máximo 300 publicações por idioma; o comando recusa a seguinte. Só lista geral completa ou busca pelo slug confirma ausência. Lista lenta, indisponível ou incompleta não derruba os artigos. | Node, banco |

### Contato

| ID | Requisito | Teste |
| --- | --- | --- |
| RC1 | A página mostra os canais diretos autorizados no idioma e, quando o formulário puder aparecer (RC2), nome, e-mail e mensagem. Sem canal e sem formulário, a página não existe. Links de Sobre não habilitam Contato. | Node, navegador |
| RC2 | No contêiner, o formulário exige `CONTACT_FORM_ENABLED=true` e aviso completo no idioma. A ativação em produção depende de [D3](#decisões-da-p4). Ligado com aviso `null`, a web inicia, registra `contact.form-without-notice` e aplica RC1 sem formulário nesse idioma. A chave não exige rebuild; o aviso, sim. A Vercel nunca mostra o formulário. | Node, navegador |
| RC3 | Validação com o schema da P2, em módulo que não leve código de servidor ao navegador, com React Hook Form. O servidor sempre valida de novo. | Node, DOM, banco, navegador |
| RC4 | Cada intenção de envio tem uma `Idempotency-Key` UUID v4, mantida em memória e reutilizada em toda nova tentativa, inclusive com o texto corrigido. Só o sucesso ou a escolha explícita "enviar como nova mensagem" cria outra. A deduplicação depende da [existência do registro](#respostas-do-envio). | DOM, banco, navegador |
| RC5 | Os estados seguem a [tabela de respostas](#respostas-do-envio). O texto digitado é preservado em todos, menos no sucesso. | DOM, banco, navegador |
| RC6 | Antes da hidratação, o botão fica desabilitado e o formulário usa `method="post"`. Sem JavaScript, `<noscript>` mostra os canais diretos. Assim, nenhum dado pessoal vai para a URL. | navegador |
| RC7 | O sucesso diz "mensagem recebida", nunca "entregue" ou "lida", e recebe o foco. | DOM, banco, navegador |
| RC8 | Ao lado do botão, informar dados guardados (`stored`), finalidade (`purpose`), retenção (`retention`) e como pedir eliminação (`erasure`). Se presente, `Site.privacyNotice` exige os quatro textos não vazios no idioma; objeto parcial ou campo em branco falha no build (RG4). | Node, navegador |

### Mídia

| ID | Requisito | Teste |
| --- | --- | --- |
| RM1 | `MediaStorage` mantém `getPublicUrl(key)` e `upload(file)`. O bucket é público, próprio e distinto do bucket de backup. A credencial de escrita existe só no job `content`, nunca na web, na API ou nos jobs de backup. | banco, Docker, navegador |
| RM2 | O envio aceita PNG, JPEG e WebP pelos bytes, até 5 MiB e 8.192 px por lado, e recusa arquivo com EXIF ou XMP, que pode trazer localização. | banco, Docker, navegador |
| RM3 | Cada envio editorial usa uma chave nova `blog/<uuid>-<largura>x<altura>.<ext>`, nunca reutilizada, com `If-None-Match: *` e `Cache-Control: public, max-age=86400`. O namespace `site/` de foto e imagem social estáticas fica fora dos comandos editoriais. | Node, banco, Docker, navegador |
| RM4 | A imagem tem largura e altura reservadas, `alt` ou `decorative`, legenda opcional, `loading="lazy"` fora da primeira imagem e `referrerpolicy="no-referrer"`. | banco, Docker, navegador |
| RM5 | Com o arquivo indisponível, ficam texto alternativo, legenda e o espaço reservado. Sem `R2_PUBLIC_URL`, a figura mostra só texto alternativo e legenda. | banco, Docker, navegador |
| RM6 | Antes de apagar imagem sem uso, `remove` [marca a chave no bucket](#imagens-limites-da-retirada) para sempre e revalida o desuso. `publish` recusa imagem ausente ou marcada na conferência, inclusive a social. `review` e `open` distinguem ausência confirmada de remoção pendente, mesmo após restaurar um backup anterior. | banco, Docker, navegador |

### SEO

| ID | Requisito | Teste |
| --- | --- | --- |
| RX1 | Cada página tem título e descrição próprios, canonical absoluto a partir da origem do build, `hreflang` só entre equivalentes publicados, Open Graph e Twitter Card. Para imagem social, emitir juntos `og:image` e `og:image:alt`, `twitter:image` e `twitter:image:alt`, com URL absoluta e descrição do idioma. Sem par ou URL pública disponível, omitir essas tags. | Node, Docker |
| RX2 | `x-default` aponta para a versão em inglês; sem ela, é omitido. | Node |
| RX3 | O sitemap inclui as páginas estáticas, a Home e, quando disponível no idioma, Contato (RC1). No contêiner, `sitemap-posts.xml` inclui a lista do blog quando houver artigo e as publicações indexáveis com `lastmod`. O índice só cita esse arquivo com `blogInNavigation` ligado em algum idioma. O build Node grava a lista de páginas em `dist/server`; o wrapper lê esse arquivo e aplica RC2 em execução. `content/` não entra na imagem. Os alternates saem do registro de rotas, porque o plugin do Astro só pareia caminhos iguais. | Node, banco, Docker, navegador |
| RX4 | Feed RSS 2.0 por idioma com as 50 publicações mais recentes: título, resumo, link, data e identificador estável. | Node, banco, Docker, navegador |
| RX5 | JSON-LD: `WebSite` na Home, `Person` em Sobre, `BlogPosting` no artigo. Usar apenas dados públicos validados para essa versão, sem deduzir autoria, vínculos ou resultados. Escapar o JSON para não fechar a tag `<script>`. | Node, navegador |
| RX6 | Busca, filtros e lista vazia têm `noindex` e canonical da lista. Artigo com `seo.noindex` no Scriptum (`PostSummary.noindex` na porta) fica fora de sitemap e feed. | Node, Docker, navegador |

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
| RD7 | O operador usa os [comandos](#comandos-do-operador) com login próprio, concessão `owner` ativa e auditoria por ID (D4). As exceções de emergência e restauração usam ator de sistema. | Node, banco, Docker |
| RD8 | A política nega por padrão. O leitor público só tem `publication.read`, em `en` e `pt-BR`. | Node, banco, Docker, navegador |
| RD9 | O canal nasce fechado. O roteiro bloqueia a edição na origem antes da exportação final. Preservar entre restaurações a última referência confiável e as restrições pendentes por artigo e idioma. Banco não conferido nunca vira referência. Após `$DONE`, só o destino verificado pode receber escritas. Retomar `release` não abre o canal: `open` exige refazer retiradas e aceitar versões antigas uma a uma; perdas são declaradas e auditadas. | banco, Docker |
| RD10 | No encerramento, a API fecha as duas instâncias HTTP, interrompe buscas de conteúdo e fecha os dois pools em paralelo, dentro do teto atual de 4 s. | banco |
| RD11 | Depois de confirmada a revogação, a concessão não permite mais confirmar escritas no banco nem [despachar escritas de mídia](#despacho-de-mídia-rd11). `revoke-grant` pode esperar a transação curta que já travou a concessão ou a seção local de despacho, nunca a resposta do bucket ou a trava editorial. Grava revogação e auditoria juntas e, em outra transação, avança a versão da política antes de sair com sucesso. Repetir completa um avanço que falhou. | Node, banco, Docker |

### Estados

Conteúdo estático inválido falha o build (RG4). O limite de 2 s das páginas sob demanda não dispensa o retorno de [carregamento](../aicontext/design-system.md).

- **Navegação completa:** busca, filtros e paginação do blog usam formulário e links `GET`, inclusive sem JavaScript. O formulário indica que os resultados abrem em uma nova página. Mesmo acima de 200 ms, o navegador controla a indicação de navegação. Não criar uma ilha para simulá-la. No documento de destino, título e cabeçalho identificam o resultado; em `main`, mostrar contagem e filtros aplicados, vazio com ação de limpar ou erro com saída para tentar de novo.
- **Atualização na mesma página:** se a interface controla uma espera acima de 200 ms, mostrar e anunciar o carregamento junto ao controle (`role="status"`), sem mover o foco. Substituí-lo por sucesso, vazio descritivo ou erro acionável. No contato, mostrar “Enviando…” e seguir RC5 e RC7.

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
| Sobre, Experiência, Projetos, 404 | Estática | Estática, mesmo HTML para a mesma disponibilidade de Contato |
| Home | Estática, sem artigos | Sob demanda, com últimos artigos |
| Contato | Estática, só canais diretos | Sob demanda, conforme RC1, RC2 e RC8 |
| Blog, artigo, feed, sitemap de artigos | Não existem (`404`) e não têm link | Sob demanda |
| Imagens de artigos | Não se aplica | R2 público |

O Astro 7.5.2 instalado oferece os dois recursos usados: `injectRoute`, para criar rotas só no modo Node, e o hook `astro:route:setup`, para mudar `prerender` de Home e Contato. Sem adapter, uma rota sob demanda falharia o build; por isso ela nem é registrada na Vercel.

### Como uma publicação aparece

1. A web pede a lista de publicações do idioma e a guarda por até 10 s, contados do início da busca. Requisições simultâneas compartilham a mesma busca. Com 5 s de idade, uma visita já dispara a renovação, sem esperar por ela.
2. No idioma pedido, só a lista geral com `complete: true` e sem o slug prova ausência. Nos demais casos (inclusive lista incompleta ou indisponível), buscar pelo slug: `200` serve o artigo, `404` prova ausência, falha ou falta de capacidade dá `503`. Se a lista demorar 1 s, iniciar a busca direta sem esperá-la. Os equivalentes vêm de `alternates` de `getPublished`, publicações autorizadas do mesmo ID.
3. Só na ausência local, procurar o link de RB9b na lista do outro idioma. Se a lista estiver incompleta e sem o slug, ou indisponível, buscar pelo slug nesse idioma. Sem resultado, tempo ou capacidade, manter `404` sem link. Canal fechado (`409`) sempre dá `503`.
4. Página, busca e paginação são funções puras sobre a lista. Feed e sitemap partem dela.
5. Filtro: em vez da lista geral, pedir uma lista por idioma e combinação exata de slugs à [API](#canal-de-conteúdo). Ela resolve os termos e a interseção numa mesma fotografia. A web aplica busca e paginação ao resultado. Chaves distintas por operação, idioma e, na lista, par ordenado `(category, tag)` com ausência explícita; no artigo, slug. Resultado vazio válido também entra em cache. Não juntar listas de momentos distintos nem usar ausência filtrada para decidir `404` de artigo.

Vencido o prazo, não se usa dado antigo: com a API fora, blog e artigo respondem `503`. Sem cache compartilhado, a expiração curta atende à regra de [invalidação](../aicontext/arquitetura.md#concorrência-e-publicação), sem fila nem evento.

### O que muda com o corte

A [validação editorial](#insumos-para-publicação) precede a inclusão no repositório público. Com deploys automáticos ativos, a Vercel publica os merges de `main`. Durante o corte e a observação, o congelamento mantém o alias no deployment observado (versão e SHA), sem seguir os merges. Só a reativação autorizada retoma a publicação automática e aposenta a contingência, após validar a borda local (spec 004, seção 9). O alias congelado não tem blog: `blogInNavigation` só é ligado após essa aposentadoria e a abertura do canal (P4p).

### Imagem real e imagem de teste

O conteúdo de `content/` é compilado, e a imagem de release só inclui material autorizado. Por isso a CI constrói a web duas vezes, do mesmo commit:

| | Imagem real | Imagem de teste |
| --- | --- | --- |
| Conteúdo estático | `content/` | `apps/web/test/content/`: fixo, inventado, nos dois idiomas, com 12 projetos |
| O que prova | E2E da P3, rotas, sockets, cabeçalhos, encerramento, blog e Home com artigos no banco; RF1 e RF2 nas páginas existentes; RF3 | Páginas com conteúdo, formulário, acessibilidade, RF1 e RF2 em toda a matriz implementada |
| Vai para release | Sim | Nunca |

Com o [PR #41](https://github.com/alfredo-petri/portfolio/pull/41) integrado (`61d4b95e`), P4r mantém em `images` as cinco imagens de release construídas uma vez e T17/T20/T33. Acrescenta as medições reais e entrega ao job de medição, por artefato temporário da mesma execução, as imagens auxiliares e o inventário de scripts por página e estado (SHA da revisão, digest da web e bytes de cada script). O job constrói só a web de teste do mesmo commit. Atualizar no mesmo PR o inventário de jobs, as guardas do workflow e `needs` direto de `ci`: falha, cancelamento, job pulado ou evidência ausente reprovam.

Por rota, idioma e estado equivalente (mesmas ilhas, tema e RUM), comparar o conjunto completo de scripts carregados: nome inteiro (hash incluído) e bytes. Script a mais, a menos ou diferente reprova. As ilhas recebem os dados no HTML. Na P4l, comparar Contato só com canais nas duas imagens quando disponível e repetir com formulário onde ambas o permitem. Medir separadamente RF1/RF2 com formulário na imagem de teste mesmo se exclusivo dela; registrar a ausência na real. Não excluir da comparação um estado comum nem ignorar diferenças em scripts comuns.

**Barreiras da imagem de teste:** (1) nome `portfolio-web-test-content`, alvo próprio no Dockerfile e rótulo `io.portfolio.content=test`; (2) `<meta name="content-source" content="test">` em toda página; (3) o processo web recusa iniciar com `PORTFOLIO_RUNTIME_ENV=production`; (4) descritor, manifesto e validação OCI recusam o rótulo; (5) o build da Vercel falha se o conteúdo de teste for pedido.

## 4. Dados

### Origem de cada dado

| Dado | Origem | Observação |
| --- | --- | --- |
| Artigos, revisões, slugs, SEO, categorias, tags | Scriptum | `getPublished`, `listPublished`, `listTerms` com `scope: "public"` |
| Tipo e imagem social do artigo | Revisão do Scriptum no idioma | O host valida `Content.metadata` como `{ type: PostType; socialImageAlt?: string }` e o par `seo.imageMediaKey` + `metadata.socialImageAlt` ao gravar, publicar e ler. Ver [porta](#portas-editoriais) e [Markdown](#arquivo-do-artigo) |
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
| `events` | — | Todas, inclusive `sequence` e `id` | — | — |
| `transitions`, `publication_history` | — | Todas, inclusive `id` | — | — |
| `proposals` | Todas | — | `state` | — |
| `revision_credits` | `organization_id`, `revision_id`, `contributor_id`, `role`, `ordinal` | — | — | — |
| `contributors` | `organization_id`, `id`, `state`, `avatar_media_key` | — | — | — |
| `app.access_grant` | As mesmas da API | — | `created_at` | — |
| `app.audit_entry` | — | As mesmas da API | — | — |
| `app.content_release` | Todas | Todas | Todas, menos `organization_id` | — |

- **Travas de linha:** `SELECT … FOR SHARE` e `FOR UPDATE` exigem `UPDATE` em ao menos uma coluna. Por isso `created_at`, que ninguém altera, aparece em `posts` e em `access_grant`; o editorial lê `revoked_at`, mas não pode alterá-lo.
- **`policy_versions`:** `lockPolicyVersion` faz `INSERT … ON CONFLICT DO NOTHING` e `SELECT … FOR SHARE` até na leitura pública. Alterar o contador só força nova consulta à política, que fica no código do host.
- **Eventos:** em `src/postgres/store.ts` da v0.7.0, `insertEvent` faz o upsert de `event_positions` com `RETURNING last_position`, depois insere em `events` sem retorno. Nenhum comando da P4 chama `listEvents` ou `getEventId`.
- **Tabelas de recursos desligados:** salvar rascunho marca propostas pendentes por `getAgentProposal`, que faz `SELECT *` em `proposals`; publicar lê os créditos da revisão; conferir o uso de imagem lê os contribuidores. Vale mesmo com agentes e comunidade desligados.

**Quem consegue ler rascunhos no banco:** os logins da API, do backup, da migração e o editorial. Para o visitante, a barreira é a biblioteca, a política, o canal e os testes. RLS foi rejeitada: com `--enable-row-security`, o `pg_dump` funcionaria sem `BYPASSRLS`, mas uma política incompleta omitiria linhas do dump, e as contagens, lidas pelo mesmo login, concordariam com ele.

### Efeito nas garantias da P3

| Garantia | Efeito |
| --- | --- |
| Backup | O dump já cobre o banco inteiro, mas falharia sem privilégio no schema novo. Privilégio, contagens, detecção de banco vazio e checagem do alvo entram na fatia que cria o schema. `readTableCounts` conta toda tabela de `app`, então a fatia que cria `app.content_release` já inclui o `SELECT` do backup em `grants.sql` e em `backup-access.sql`. Sem o schema, a imagem nova grava hash nulo para as migrations do Scriptum |
| Baseline | Versão 2: contagens de `scriptum` e hash das migrations dele. A versão 1 continua aceita e compara só `app`, `auth` e `pgboss`, inclusive se o dump já tiver `scriptum` |
| Eliminações e sanitização | Não mudam. Nenhuma transação do Scriptum toma a trava `7303004`, e a leitura pública não depende de concessão |

### Conferência depois de restaurar

**O problema:** backup às 3h, artigo retirado às 10h, restauração às 15h. No banco restaurado, o artigo volta a constar como publicado. Com uma correção posterior ao backup, volta o texto antigo.

**Trava:** `app.content_release` tem chave primária na organização, estado, versão, identificador do cluster, OID do banco, instante do backup, ator e data. Guarda também bloqueio da origem por ID de restauração, geração editorial, referência esperada ou motivo da pendência e recibo da última operação editorial protegida. Cada gravação incrementa a versão. Só `open` com os dois identificadores atuais permite leitura; sem linha, `closed`, `restored` ou identificadores divergentes dão `409`; erro de leitura dá `503`.

#### Referência entre ciclos

Separar **fotografia** (o que está publicado no banco) de **referência** (o que pode voltar ao ar). A fonte é a exportação final completa da origem conferida, aberta ou fechada, sob a barreira abaixo. Se a origem ainda aguarda conferência, exportar a fotografia para diagnóstico, mas transmitir sem substituir a referência anterior, as retiradas acumuladas e eventual perda ou lacuna de prova. Repetir em cada sucessor, mesmo com backup de outra geração. Nunca usar o dump, a fotografia pendente, `close` ou `$DONE` para atestar uma abertura.

**Custódia.** O roteiro mantém fora dos volumes restaurados e de `$WORK` um registro privado do host por ambiente e organização, com geração, banco ativo, ciclo, sequência, referência (origem, quantidade e hash), restrições por `(postId, idioma)` e operação em curso. Guardar listas imutáveis separadas por ciclo na área editorial. O host confere identidade, permissões, sequência e bytes, e entrega ao job apenas a entrada daquele plano. Gravar com temporário, `fsync`, troca atômica e `fsync` do diretório antes de avançar. Hash detecta divergência, não autentica o registro. Só os artefatos que o roteiro da P3x efetivamente sela em `$WORK/state` têm a proteção dele; o job editorial não recebe a chave nem esse diretório.

**Transição sob concorrência.** Usar uma trava do host por organização para serializar intenção, execução e reconciliação de `open`, `publish` e `withdraw` com a captura final. A manutenção barra novas admissões antes de esperar as anteriores. Após queda do controlador, provar a saída do job e o fim da transação antes de decidir o resultado. Não prender `close` ou revogação nessa espera. Preservar a trava consultiva, a ordem de RD11 e a revalidação final:

1. Após simulação e autorização, antes de permitir o efeito, persistir uma intenção de uso único vinculada ao plano, operação, geração e banco. `withdraw` já impõe veto conservador nesse idioma, inclusive se o canal estiver fechado. `publish` não remove veto por intenção. Para `open`, preparar a próxima geração e a lista exata proposta, sem promovê-las. Sem gravação durável, não despachar.
2. Na mesma transação da mudança pública, conferir o antecessor e gravar o recibo (operação, geração, sequência e hash do plano). Só `open` confirmado, com auditoria e todas as verificações, encerra a pendência e inicia nova geração. `close` e a barreira preservam os recibos. Nenhuma segunda operação pode sobrescrever recibo ainda não reconciliado.
3. Antes da próxima operação ou exportação, confrontar intenção e recibo no banco ativo comprovado, nunca no dump. Com commit comprovado, consolidar uma vez no host: `open` fixa a lista conferida como base da nova geração; na geração conferida, `publish` registra a revisão autorizada e só então substitui eventual veto daquele item. Retirada confirmada mantém o veto. Com aborto comprovado, descartar só a mudança tentada. Na dúvida ou perda do banco, nunca promover a candidata, apagar veto ou presumir aceite. Transportar a intenção de retirada não resolvida como veto: se o item reaparecer, retirá-lo.

Reter prova e restrições enquanto algum ciclo, abandono, intenção ou conferência depender delas, além da limpeza de `$WORK` e do descarte de volumes. Só limpar material substituído após comprovar a nova geração, persistir a sucessão e verificar que não há dependentes. Preservar auditoria. A falta de arquivo esperado não é autorização para recomeçar.

**Cópia física:** fora da garantia do roteiro, pois preserva até os identificadores e pode nascer aberta. Antes de servir tráfego, executar `content-channel close --restored`: cria ou muda a linha para `restored`, mesmo com IDs iguais. `close` comum preserva `restored`; só `open` com conferência o desfaz.

**Pré-condição do [roteiro de restauração e descarte da origem (P3x)](https://github.com/alfredo-petri/portfolio/pull/36).** Nos passos 2 e 8, `stop_services api-a api-b worker` procura rótulos do Compose e `release` grava `$DONE` antes de `open_stack "$NEW"`, também só para Compose. Isso não cobre os slots promovidos pela CLI. A P4 exige o contrato de manutenção da segunda parte da P3, integrado entre CLI, Compose, systemd e restauração:

- Desde a entrada em manutenção, mesmo em perda total sem exportação, gravar em disco o ciclo vigente, vinculado a `$ID`, ambiente e origem. Sob a trava comum à CLI e aos timers, impedir novas partidas, inclusive por reinício automático ou reboot. Esperar operações de deploy pendentes, drenar ou interromper escritas da API e do worker e provar que não restam sessões desses serviços capazes de confirmá-las.
- Inventariar jobs avulsos e agendados, inclusive `content` e `migration`. Impedir concorrentes, admitir só as operações previstas na etapa e provar a saída dos jobs de mídia antigos mesmo sem sessão, banco ou volume desde o início. Sem prova, parar antes de isolar ou liberar. Saída não cancela requisição já entregue ao transporte (RD11, RM6).
- Conferir estado e contêineres reais de API e worker nos slots `a` e `b`, tanto da CLI como do Compose, inclusive o worker único antigo, gerações em drenagem, órfãos e contêineres reiniciando. Todos devem estar parados e impedidos de voltar. Identidade incerta, inspeção falha ou prova incompleta interrompe o roteiro.
- Manter a proteção até a liberação do destino ou o abandono seguro. Antes de `$DONE`, revalidar a prova a cada retomada, antes de cada exportação e antes de isolar. Se houver intervalo sem prova, invalidar as exportações e refazê-las com a origem protegida; sem isso, parar. Preservar as verificações de `close_stack` e `origin_closed` da P3x, inclusive com `LOST=yes` e na instalação só com Compose.

| Passo do roteiro | Acréscimo | Fatia |
| --- | --- | --- |
| 2. Fechar a origem | Com a prova acima e origem acessível, bloquear e drenar a edição, exportar a lista e fazer a exportação final obrigatória de eliminações, com cobertura até a parada das escritas (004, 8.1). Fazer também o backup final se possível. Ele não substitui nenhuma das exportações. Só então `close_origin` | P4p |
| 5. Criar o banco novo | Senha editorial em `provision.env`, vinda do pacote `config/` | P4n |
| 7. Migrar e aplicar | Na transação que revoga concessões, `merge` impõe `restored`, instante do backup, ciclo e pendência determinada fora do dump. Descartar bloqueio e recibo herdados. Vale sem linha, sem schema no backup ou no mesmo banco esvaziado | P4p |
| 8. Conferir e liberar | `verify` exige esses valores antes de `release`. Vincular a sucessão ao destino verificado, efetivando-a com `$DONE`. Com o stack no ar e o canal fechado, fazer `review`, retiradas e `open`, ou seguir o caso de perda total | P4p |

**Barreira de edição (passo 2):**

1. Desde a P4n, `term`, `draft`, `publish`, `withdraw` e, quando entrarem, `upload`, `remove` e `open` tomam a mesma trava consultiva exclusiva por organização antes de ler o bloqueio. Só entram se ele estiver vazio. Todas as escritas usam a sessão que detém a trava, mantida até o último efeito, inclusive no bucket. Detectada a perda da sessão, interromper o comando, sem reconectar para gravar. Na P4m, antes de concluir a drenagem, impedir novas partidas dos jobs de mídia e provar que os anteriores terminaram, inclusive se perderam a sessão. Despachos em trânsito seguem RM6.
2. O roteiro confere `before_switch` e o banco da origem. Em transação curta, `export` cria ou atualiza a linha com o bloqueio de `$ID` e fecha o canal como `close`, sem esperar a trava consultiva. Recusa bloqueio de outro ID. A partir do commit, novas edições são recusadas (`conflict`). **Depois** toma a trava, sem segurar linha, espera terminar a edição já admitida e relê o bloqueio. Só com o mesmo ID exporta todas as publicações, inclusive além de 300, numa única fotografia do banco. `close` e revogação continuam disponíveis e não apagam o bloqueio.
3. Antes de `close_origin`, exigir com origem acessível a fotografia completa e o registro durável de sua prova (`$ID`, organização, banco, quantidade e hash) no host e no estado do roteiro em `$WORK/state`. Falha desta exportação impede isolamento e `merge`; não é perda total. Distinguir uma prova **herdada** indisponível: registrar a pendência bloqueante sem promover a fotografia. Vincular fotografia, referência efetiva, restrições e lacunas ao ciclo no plano confirmado de `merge` e em `verify`. `review` e `open` recusam lista trocada, truncada ou sem vínculo de sucessão.
4. O bloqueio sobrevive à saída do job, queda e reinício. Retomar com o mesmo `$ID`, sem desbloquear por prazo. Usar a trava de manutenção do host para revalidar `.current` e serializar reserva, exportações, isolamento, troca e abandono entre ciclos. Ela não substitui o bloqueio no banco.

**Abandono antes da troca com origem disponível (`back_to_origin`):**

1. Sob essa trava, conferir ciclo, origem e ausência de `$DONE`. Remover o destino (`drop_restored`) e desfazer o isolamento (`unseal_origin`). Antes de `leave_host`, invalidar as exportações para a troca abandonada, não a referência nem os vetos da origem. Registrar em disco, fora de `$WORK`, a devolução pendente com ID do ciclo, identidade da origem e quem reassume o host. Não esperar `open_stack "$OLD"` para devolver o host.
2. Após `leave_host`, inclusive na retomada, não repetir `take_host`. Sob a trava, conferir a devolução pendente, `.current` e a ausência de sucessor antes de `open_stack "$OLD"`. Confirmar a mesma origem ativa e saudável, retirar apenas o bloqueio efetivo comprovado por atualização condicional e encerrar a pendência. Repetir após queda aceita uma limpeza já concluída. O canal continua fechado.
3. Se a origem não subir, a pendência não impede outro ciclo. Na reserva, o sucessor assume em disco a pendência da mesma origem e invalida o roteiro anterior. Antes da transferência, persistir o ID efetivo e o pretendido. Sob manutenção, trocar um pelo outro em atualização condicional, sem intervalo livre, antes de `export`. Só depois do commit consolidar o novo ID em disco.
4. Na retomada ou em novo abandono, preservar a prova mesmo sem acesso ao banco. Antes de transferir ou limpar, reler a linha sob trava e reconciliar com a última transição comprovada. Em A → B → C, se B desistir antes do commit da transferência, C herda A; se desistir depois, herda B, mesmo com a confirmação em disco interrompida. Nunca inferir o bloqueio pelo último ciclo. Se já houve limpeza comprovada, aplicar a barreira normal. Origem divergente, ID alheio ou dúvida interrompem a operação. Em perda total, vale a exceção da 004, sem desbloquear a origem.

**Fronteira da troca (passo 8 e “A origem sumiu no meio” da P3x):** sob a trava de manutenção, conferir `.current`, reserva do ciclo e posse de `$NEW` nas duas topologias. Se não for possível determinar o estado de `$DONE`, parar.

- **Antes de `$DONE`:** persistir a prova de `verify` vinculada ao ciclo, volume e banco de destino. Enquanto `$OLD` é ativo, manter `before_switch` e `origin_closed`. Em `release`, inclusive na retomada, `stack_uses "$NEW"` já é obrigatório: repetir `claimed`, `new_volume_free` e as provas de manutenção e isolamento sem chamar `before_switch`, que exigiria a configuração antiga. Com `LOST=no`, comprovar identidade, selo, ausência de contêineres ligados ao volume e inacessibilidade para PostgreSQL, mesmo com banco ilegível. Se o volume sumir, parar até comprovar e declarar a perda conforme a P3x. Falha do R2 não é perda total.
- **Com `LOST=yes` antes de `$DONE`:** a reserva indica ausência do volume. Repetir a prova de ausência (`origin_gone`) a cada retomada e imediatamente antes da troca ou do abandono sem retorno à origem. Se `$OLD` reaparecer ou houver dúvida, bloquear troca e abandono, manter a manutenção e levar o caso ao proprietário. Não desfazer a declaração de perda, ligar ou remover `$OLD`. Preservar as exportações finais válidas; a declaração não substitui o aceite auditado de eventual intervalo sem cobertura (004, seção 8.1).
- **Depois de `$DONE`:** a troca é irreversível, mesmo se a subida falhar. Recusar abandono e declaração de perda. Retomar `release` sem regravar `$DONE`, repetir a restauração ou abrir o canal. Conferir a reserva (`reserved_here`) sem consultar, montar ou ligar `$OLD`, que pode sumir ou voltar. Revalidar a manutenção e subir ou reconciliar somente `$NEW`. Completar a sucessão editorial interrompida usando apenas o plano persistido, `$DONE` e o destino verificado. Antes de autorizar escritas, conferir volume e banco contra a prova de `verify` e demonstrar pela configuração e pelos serviços reais que só esse destino pode recebê-las, inclusive após reboot. Manter a manutenção até confirmar a saúde e os slots esperados.

O registro e o descarte da origem seguem separados da subida (004, T41). Manter `$OLD` fora de rotas, jobs e backups. Preservar as provas do ciclo, da perda ou do reaparecimento. Se a origem sumir antes do registro, guardar a evidência da ausência. Se já registrada, manter a pendência e os alertas até comprovar o descarte autorizado. Ausência não prova descarte.

`review` e `open` reaplicam primeiro todos os vetos: publicação vetada exige retirada, nunca `--accept`. Depois comparam por ID e idioma com a referência confiável, não com a última fotografia:

| Caso | O que o operador faz |
| --- | --- |
| Publicado aqui, ausente da referência | Retira de novo. `open` recusa enquanto restar algum |
| Revisão diferente | Retira, ou aceita a versão antiga com `--accept <artigo>:<idioma>` em `open`. Sem uma das duas, `open` recusa |
| Só na referência | Não recriar automaticamente. Para voltar ao ar, preparar rascunho a partir do original e publicar só depois da conferência |

O aceite não tem estado intermediário: vale só para aquele `open`, entra no código de confirmação e gera uma entrada de auditoria por artigo, com as duas revisões.

**Perda e indisponibilidade.** Perda real do banco (004, 8.1) não é sinônimo de `LOST=yes`, que trata do volume.

- Perda após prova final válida: manter a comparação normal. Uma referência herdada íntegra com todas as restrições intermediárias comprovadas continua válida se a origem pendente se perder. A perda não converte a fotografia em referência nem dispensa conferência.
- Perda real antes da prova final: conservar a referência anterior aplicável, os vetos e as divergências; exigir também declaração para o intervalo descoberto. Só admitir perda sem lista se a perda impediu produzir a referência e não houver referência herdada exigível. Propagar a lacuna nos ciclos seguintes, inclusive com origem novamente legível.
- Erro de leitura, cadeia incerta, arquivo esperado perdido ou inválido: bloquear a abertura até recuperar e validar a prova; jamais autorizar `--origin-lost` por isso. Registrar a pendência mesmo sem poder ler a lista. Liberar o restante do produto após verificar o bloqueio e cumprir todos os gates da 004/P3x e a exportação obrigatória quando aplicável.

`open --origin-lost` lista tudo o que ficará público e mostra a declaração: "Retiradas e mudanças feitas depois de `<instante do backup, ou desconhecido>` podem ter se perdido. Confirmo que conferi os artigos listados." Vincular também a lacuna original, mesmo restaurando backup posterior. A declaração entra no código, e a auditoria grava `origin_lost`, o instante do backup e o da abertura. Sem referência não há revisão para `--accept`. A declaração não substitui a confirmação da cobertura de eliminações da 004.

### Imagens: limites da retirada

A imagem é pública desde o envio. Retirar o artigo não a apaga. Depois de apagada pode vir do cache por até 24 h; em urgência, Alfredo limpa o da Cloudflare no painel.

**Uma chave retirada não volta.** A trava do banco não cancela um `DELETE` em trânsito. A P4m guarda no mesmo bucket de mídia, fora da restauração do banco, um objeto vazio `retired/<sha256 da chave canônica>`, sem metadados próprios, expiração, sobrescrita ou remoção. Em [bucket público](https://developers.cloudflare.com/r2/buckets/public-buckets/) a marca também é pública para quem souber o endereço. Não expor listagem nem aceitar esse prefixo como mídia. Só o job `content` escreve, com a credencial de D2.

**Remoção sob a trava editorial:**

1. Com confirmação e concessão válidas, conferir que nenhuma publicação em nenhum idioma usa a chave no corpo ou na imagem social, inclusive com canal fechado. Exigir visão completa: `getMediaUsage` da v0.7.0 filtra por permissão. Em dúvida, recusar.
2. Criar a marca com `If-None-Match: *` e confirmar por `GET` assinado no endpoint S3, inclusive se já existia. Sem confirmação, não despachar `DELETE`. Um `PUT` sem resposta pode terminar depois de uma leitura negativa; uma marca tardia sozinha nunca dispara remoção.
3. Antes de cada `DELETE`, exigir a mesma sessão com a trava, marca confirmada e nova verificação de uso. Aplicar o [despacho de RD11](#despacho-de-mídia-rd11) separadamente à marca e à remoção. Queda ou revogação interrompe os próximos passos, sem desfazer a marca. Retomar com nova confirmação e todas as conferências, inclusive se a marca já existe. Se a imagem já sumiu, basta confirmar a ausência. Um novo envio usa outro UUID.

**Marca tardia:** a ausência vale no instante da leitura, não há commit atômico entre R2 e PostgreSQL. Se um `PUT` anterior chegar depois dessa leitura, antes ou depois do commit de `publish` ou `open`, pode existir referência viva com marca. Preservar o objeto: a marca impede novas admissões quando observada, mas nunca autoriza apagar por si. Revalidar uso no corpo e no par social de todos os idiomas também na retomada. Sem nova prova de desuso, nenhum `DELETE`.

**Leitura direta, [sem cache](https://developers.cloudflare.com/r2/reference/consistency/):** para provar ausência, exigir `404 NoSuchKey` por `GET` assinado. Erro ou resposta ambígua bloqueia a operação. Sob a mesma trava, aplicar a regra ao corpo e à imagem social:

| Comando | Conferência |
| --- | --- |
| `upload` | Exigir UUID novo e ausência da marca antes do envio. Nunca repetir envio incerto na mesma chave |
| `publish` | Exigir imagem presente e marca ausente. `HEAD` positivo da imagem ou registro no Scriptum não basta |
| `review` e `open` | Relatar pendências e faltas. `open` repete a leitura, inclusive com `--origin-lost`, e inclui o resultado na confirmação. Imagem presente e marcada impede abrir enquanto houver a referência. Imagem comprovadamente ausente no restauro, mesmo marcada, só gera aviso |

O [cliente S3 atual](../packages/operations/src/s3.ts) já assina `GET`, `HEAD` e `PUT` condicional. Na P4m, restringir o novo `DELETE` à chave de imagem validada no adaptador de mídia; os jobs de backup não ganham essa operação.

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

P4a migra `SeoHead` e os testes de `alternates(id, site)` para a nova assinatura. Cabeçalho, alternador, SEO e sitemaps usam a mesma disponibilidade por ID e idioma. Registrar um caminho não publica a página. O destino de saída de RG3 não cria um equivalente. Manter o primeiro foco no link para o conteúdo e posicionar o alternador antes dos links variáveis na ordem natural, sem `tabindex` positivo ou links fictícios.

### Conteúdo versionado

```ts
type YearOrMonth = string // "AAAA" ou "AAAA-MM"
type Localized<T> = { en: T | null; "pt-BR": T | null } // null = não existe neste idioma
type MediaRef = { key: `site/${string}`; alt: string } // alt não vazio
type Channel = { kind: "email" | "linkedin" | "github"; url: string }
type Profile = Localized<{
  headline: string; introduction: string; photo?: MediaRef // Sobre: opcional
  professionalLinks?: Channel[]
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
  channels: Localized<Channel[]>
  blogInNavigation: Record<Locale, boolean>
  privacyNotice: Localized<{ stored: string; purpose: string; retention: string; erasure: string }>
  shareImage?: Localized<MediaRef> // imagem do site e alt próprios por idioma
}
```

Cada `Localized` declara `en` e `pt-BR`. `null` representa ausência; um objeto presente precisa cumprir o contrato inteiro. `photo` e `shareImage` exigem chave e `alt` não vazio no idioma, mesmo que a chave seja a mesma. Sem imagem autorizada naquele idioma, omitir a referência. Não usar título, nome do arquivo ou texto do outro idioma como descrição.

`professionalLinks` pertence à biografia; `Site.channels` alimenta Contato e os canais da Home. Lista vazia, campo opcional omitido ou versão `null` não produz links. Não herdar entre superfícies ou idiomas. A disponibilidade de Contato segue RC1 também no menu, na Home, nos equivalentes e no sitemap. Na P4l, quando depender só da chave de execução, selecionar no contêiner a variante do menu estático correspondente à disponibilidade, inclusive sem JS ou rebuild.

Para foto e compartilhamento, validar caminhos canônicos sob `site/` desde P4a; recusar `blog/`, `retired/`, segmentos vazios ou relativos, escapes e aliases. Na P4m, `content-media`, corpo e par social do artigo só aceitam chaves estritas de RM3, mesmo se o registro do banco disser o contrário.

O repositório é público: aplicar os [critérios editoriais](#insumos-para-publicação) antes de versionar, inclusive para campos compartilhados. O Tailwind não varre `content/`, para o texto não alterar o CSS.

### Portas editoriais

`PostRepository` e `PostRendererAdapter` mantêm as assinaturas do [guia](../aicontext/integracoes/scriptum.md). O mesmo adapter oferece uma leitura com prova de completude para a P4:

```ts
// Uma instância por organização e idioma.
interface PostRepository {
  listPosts(): Promise<PostSummary[]>
  getPostBySlug(slug: string): Promise<Post>
}
type PostListResult = { items: PostSummary[]; complete: boolean }
interface PostListing {
  readList(filter?: { category?: string; tag?: string }): Promise<PostListResult>
}
type Term = { id: string; kind: "category" | "tag"; name: string; slug: string }
type PostSummary = { id: string; slug: string; title: string; excerpt: string; noindex: boolean; publishedAt: Date; updatedAt: Date }
type SocialImage = { imageKey: string; imageAlt: string } | { imageKey?: never; imageAlt?: never }
type Post = PostSummary & {
  type: PostType; locale: Locale; document: PostDocument
  seo: { title?: string; description?: string } & SocialImage
  terms: Term[]
  equivalents: { locale: Locale; slug: string }[]
}
class PostNotFoundError extends Error {}    // não publicado neste idioma, por qualquer motivo
class PostUnavailableError extends Error {} // fonte fora do ar; pode repetir

interface PostRendererAdapter { type: PostType; render(post: Post): React.ReactNode }
```

- `getPostBySlug` projeta de `getPublished` apenas os campos de `Post`. Da **mesma revisão publicada no idioma**, extrai `type` e projeta `seo.imageMediaKey` → `seo.imageKey` e `metadata.socialImageAlt` → `seo.imageAlt`. Nunca enviar `metadata` genérico pelo canal. `listPublished` não traz `metadata`: o resumo não fornece o par. Não buscar rascunho nem combinar revisões para completá-lo.
- Validar o par na API e na web. Ausência de ambos é válida. Recusar par incompleto ou descrição em branco; na leitura, não expor a imagem nem o valor inválido. Nenhuma descrição implícita ou decorativa para imagem social. A tag [v0.7.0, tipos](https://github.com/alfredo-petri/scriptum/blob/5ec84a539b52f32fd2a9fe02c033b7c06e6f4247/src/core/types.ts#L266-L285) e a [leitura publicada](https://github.com/alfredo-petri/scriptum/blob/5ec84a539b52f32fd2a9fe02c033b7c06e6f4247/src/core/service.ts#L2083-L2105) já atendem ao contrato; mudar de versão exige revisão de compatibilidade.
- `listPosts()` projeta só `items` da lista geral para consumidores que só exibem resumos. No fluxo da P4, do canal ao cache, à renovação e ao chamador, usar `readList` com `complete` obrigatório, nunca inferido pelo tamanho. A publicação limita o idioma a 300. Em excesso fora do contrato, retornar os 300 mais recentes da consulta, `complete: false` e evento; preservar acesso direto por slug (RB11).
- **Datas por `(postId, idioma)`:** em `getPublished` e `listPublished`, mapear `firstPublishedAt` → `publishedAt` do Portfolio e `publishedAt` do Scriptum → `updatedAt`. Na v0.7.0, [atualizar](https://github.com/alfredo-petri/scriptum/blob/5ec84a539b52f32fd2a9fe02c033b7c06e6f4247/src/postgres/store.ts#L961-L976) preserva `first_published_at`; [retirar](https://github.com/alfredo-petri/scriptum/blob/5ec84a539b52f32fd2a9fe02c033b7c06e6f4247/src/postgres/store.ts#L911-L918) remove a linha. Reinserir gera as duas datas de novo. Manter a ordem do cursor (`first_published_at` e `post_id` decrescentes), sem reordenar por `Date` arredondada. Usar início do período em Home, lista, artigo, `datePublished` e `pubDate` do RSS (GUID estável por ID e idioma); atualização no artigo, `dateModified` e `lastmod` do sitemap. Rascunho não altera nenhuma delas.
- `render` continua devolvendo React, usado pelo Astro só no servidor, sem hidratação. Os quatro tipos usam o mesmo renderer na P4.
- O registro de blocos é compartilhado entre quem grava e quem renderiza. Um bloco usado em publicação não sai do registro.

### Canal de conteúdo

HTTP em `/run/portfolio/content/{a|b}.sock`, servido pelo processo da API em uma instância Fastify separada. Não passa pelo Nginx, não tem sessão e recusa qualquer outra rota. Aceitar o slug ASCII de até 200 caracteres também no roteador do detalhe.

| Rota | Resposta |
| --- | --- |
| `GET /content/v1/posts?locale[&category=<slug>][&tag=<slug>]` | `200 { items: WireSummary[], count: number, complete: boolean }`, com ou sem filtros |
| `GET /content/v1/posts/{slug}?locale` | `200 Post`; `404 not_found` |

Erros usam o envelope da P2: `400 validation_failed`, `404 not_found`, `503 unavailable`. Canal fechado responde `409 channel_closed` em todas, e a web mostra o `503` ao visitante, sem disparar o alerta de `5xx` da API. Datas em ISO 8601 UTC. Mudanças em `v1` só acrescentam campos, porque web e API de versões vizinhas convivem na troca de slot.

- **Permissões:** diretório `0750` do UID da API; ACL de travessia e de socket só para o UID da web. Nginx e demais usuários não têm acesso.
- **Slots:** a web tenta o último slot que respondeu. Socket ausente, conexão recusada ou cortada antes da resposta e `503` levam ao outro na hora. Com 1 s sem resposta, ela pergunta também ao outro, usa a primeira resposta válida e cancela a que sobrar. Em operação normal só um slot existe, então não há trabalho dobrado. `400`, `404` e `409` são respostas válidas e não trocam de slot.
- **Prazos:** a página espera no máximo 2 s. A busca segue por até 5 s, mesmo que a página já tenha respondido `503`, e serve ao visitante seguinte; sem isso, uma lista lenta nunca ficaria pronta. Resposta de até 2 MiB.
- **Filtros:** aceitar no máximo um slug válido por tipo. Na API, chamar `listTerms(ctx, { language, kind, scope: "public" })` para cada tipo pedido. A v0.7.0 não pagina termos. Examinar o resultado integral autorizado e resolver por igualdade de tipo, slug e idioma. Ausência comprovada devolve lista vazia completa, sem `listPublished`; erro ou ambiguidade não prova ausência. Passar os IDs encontrados juntos a `listPublished` (`category`, `tag`); sem filtro, dispensar a resolução. Não enviar o catálogo à web.
- **Coerência:** uma montagem por chave de cada vez, no máximo 2 das 4 conexões do pool; reservar as demais aos artigos. Usar uma transação `REPEATABLE READ` por montagem no pool dedicado, com `Store.transaction` do adapter público vinculado à mesma transação externa durante a resolução e todas as páginas. Manter a política e `lockPolicyVersion` da biblioteca, sem acesso editorial. Seguir o cursor opaco em páginas de 50 até `null` (inclusive página extra após 300) ou até provar excesso. Só marcar `complete: true` após esgotar a consulta sem exceder 300 ou provar ausência do termo. Página curta sozinha não prova fim. Limitar cada consulta a 1 s; o Scriptum não aceita cancelamento, então parar entre chamadas no cancelamento ou encerramento. Erro de serialização, cursor repetido ou resultado inconsistente invalida o conjunto. Não completar com outro slot.
- **Por página de artigo:** no máximo uma lista e uma busca por slug por idioma (até quatro buscas lógicas, cada uma sujeita à troca de slot), dentro dos mesmos 2 s. Com duas listas completas em cache, slug ausente nas duas não gera busca direta. Até duas buscas simultâneas por processo fora das listas. Requisições iguais compartilham a busca; guardar `200` e `404` por até 10 s por chave, sem renovação antecipada das negativas. Contar chaves e respostas nos 8 MiB de RN9; falha pausa 2 s, não prova ausência.

**Limites no fio.** JSON compacto em UTF-8, sem escapes opcionais. `WireSummary` é `PostSummary` com datas ISO e `title` e `excerpt` substituídos por `titleBase64` e `excerptBase64` (Base64 canônico do UTF-8). Só o transporte usa essa codificação. Com os [limites da v0.7.0](https://github.com/alfredo-petri/scriptum/blob/5ec84a539b52f32fd2a9fe02c033b7c06e6f4247/src/core/validation.ts#L8-L30), escapes JSON podem custar 6 bytes por unidade UTF-16. Em Base64, 300 + 1.000 unidades bem formadas custam até 5.200 bytes; slug ASCII até 200, UUID, datas, campos e pontuação mantêm cada resumo abaixo de 6 KiB. Os 300 e o envelope cabem em 2 MiB. O detalhe sem Base64 cabe em 700 KiB: documento JSON até 512 KiB sem dupla serialização, até 40 termos projetados (8 categorias e 32 tags), textos, SEO, descrição social dentro dos 16 KiB de `metadata` e um equivalente.

Conferir bytes efetivos antes de enviar e ao receber, `Content-Length` exato, esquema, UTF-8, decodificação estrita, IDs únicos e `count` igual ao número de itens enviados. Só guardar a resposta inteira validada, contabilizada no fio (RN9). Excesso, truncamento ou `complete` ausente são falhas, nunca lista parcial aproveitável, prova de ausência ou resultado vazio.

### Configuração

| Variável | Serviço | Forma exata | Quando é obrigatória |
| --- | --- | --- | --- |
| `API_CONTENT_SOCKET_PATH` | API | `/run/portfolio/content/a.sock` ou `/run/portfolio/content/b.sock`, com a mesma letra de `API_SOCKET_PATH` | Opcional na P4g: sem ela, a API não abre o canal. A P4h a torna obrigatória com `PORTFOLIO_RUNTIME_ENV=production` |
| `WEB_CONTENT_SOCKET_DIR` | web | Exatamente `/run/portfolio/content` | Criada na P4h, já com a infraestrutura e obrigatória em `production`. Fora dela, a ausência equivale a canal fora do ar |
| `CONTACT_FORM_ENABLED` | web | `true` ou `false`; outro valor impede o início | Nunca; ausente equivale a `false` (P4l). Manter desligado em produção até D3. `true` sem o aviso não impede o início (RC2) |
| `R2_PUBLIC_URL` | web e job `content` | Origem HTTPS exata, sem barra final, diferente de `PUBLIC_ORIGIN`; em produção, `https://media.alfredopetri.dev.br` (D2) | Nunca na web (RM5); no job, com os outros `R2_*` |
| `R2_ENDPOINT`, `R2_BUCKET_NAME`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY` | Só o job `content` | Nomes do [guia de storage](../aicontext/integracoes/storage.md). Token de leitura e escrita de objetos, restrito ao bucket de mídia | Todos ou nenhum (P4m). Sem eles, `content-media` e artigo com imagem são recusados; artigo só com texto funciona |
| `PORTFOLIO_EDITOR_PASSWORD` | Provisionamento | Como as demais senhas de papel | Em `db:provision-roles`, desde a P4n, que muda no mesmo PR o pacote `config/` e o roteiro de restauração |

O job `content` usa UID/GID 10005, com área de entrada e saída `/var/lib/portfolio/content` (`0700`, mesmo dono). Além de `x-firewall-gate` e da trava de despacho da P4m quando aplicável, montar só arquivos regulares necessários ao comando, `0600` desse UID, sem links: `--file`, `--origin-list` e plano protegido da P4p somente leitura; `--out` novo, criado antes pelo roteiro, gravável só na exportação. A lista fica nessa área por `$ID`, separada de `$WORK` (`/var/lib/portfolio/restoration/$ID`). Não montar diretórios, registro do host ou segredos de restauração. O host guarda os originais protegidos e confere o hash das cópias de entrada contra o plano.

Na fatia que introduz cada job ou variante, atualizar juntos os inventários fechados de serviços e jobs, imagem, UID, perfil, comando, redes, variáveis, montagens, endurecimento e gate no Compose, validador (`JOB_SERVICES` e mapas associados), roteiro, fixtures e provas de release. Incluir `content` desde P4n, exportação e planos na P4p e os dois lados da trava de despacho na P4m. No roteiro integrado do #36, atualizar também entradas de confirmação e inventário esperado dos jobs (`command-inputs.ts`, `runbook-expected.ts`), inclusive nas retomadas. Conferir os jobs reais na manutenção, inclusive avulsos fora do systemd.

**Trava de despacho (P4m):** no host único, provisionar um arquivo regular vazio e permanente em sistema de arquivos local, fora da área editorial, sob controle do administrador. Montar o mesmo arquivo somente para leitura em `content` ao executar `content-media` e em `migration` ao executar `revoke-grant`. Validar identidade do arquivo, acesso dos dois UIDs, `flock` na imagem e exclusão real entre contêineres. Sem substituir o inode, criar cópia privada ou aceitar link. Ativação e rollback exigem versões compatíveis dos dois comandos: não admitir outra via de revogação concorrente sem a trava.

Só comandos que precisam do bucket recebem `/etc/portfolio/content-media.env` (`0600`) por `env_file`, sem montar o arquivo. O validador recusa `PORTFOLIO_R2_*` no job, credencial `R2_*` em outro serviço e bucket igual ao de backup.

### Comandos do operador

Rodam no job `content` do Compose: imagem da API, login `portfolio_editor`, `net-migration-pg` e, só para o bucket, `net-egress-r2`. Exigem `owner` ativo, exceto `export` do roteiro e `close`, auditados como sistema.

**Ativação real.** P4n habilita `term`, `draft` e `list`. Testar publicação e retirada só em fixtures isoladas. Os caminhos reais de `publish` e `withdraw` exigem P4p integrada, roteiro protegido e intenção vigente do host, inclusive em execução direta e rollback. Recusar antes do primeiro efeito se faltar proteção. Durante conferência permitir a retirada protegida, mas não publicação. Fora dela exigir geração conferida, inclusive com canal fechado.

| Comando | Efeito | Código | Resultado |
| --- | --- | --- | --- |
| `content-post term --file <termo.json>` | Cria ou traduz uma categoria ou tag: `{ id?, kind, en?, "pt-BR"? }`, com `name` e `slug` por idioma | Não | `termId` |
| `content-post draft --file <artigo.md>` | Cria o artigo ou, com `id` no cabeçalho, uma nova revisão | Não | `postId`, `locale`, `revisionId` |
| `content-post list [--post <id>]` | Sem opção, as publicações; com ela, cada idioma do artigo com a revisão atual e a publicada. A v0.7.0 não lista rascunhos sem o ID | Não | IDs, slugs e estados |
| `content-post publish --post --locale --revision` | Envia à revisão, aprova e publica. Repetir depois de uma falha continua de onde parou | Sim | `revisionId` |
| `content-post withdraw --post --locale` | Retira do ar | Sim | Chaves das imagens sem uso |
| `content-media upload --file <imagem>` | Valida, grava no bucket e registra | Não | `key`, `width`, `height` |
| `content-media remove --key` | Marca em definitivo e apaga imagem sem uso (RM6); a simulação não grava | Sim | `key` |
| `content-channel export --restore-id <ID> --out <arquivo>` | Só no passo 2 da restauração vigente: bloqueia, drena e fotografa ID, idioma, slug, revisão e datas de cada publicação; a origem determina se pode servir de referência | Não | Quantidade |
| `content-channel review [--origin-list <arquivo>] [--origin-lost]` | Compara sem mudar nada | Não | Vetos, diferenças, lacunas e situação das imagens (P4m) |
| `content-channel open [--origin-list <arquivo>] [--origin-lost] [--accept …]` | Repete a conferência e abre o canal | Sim | O que ficou público |
| `content-channel close [--restored]` | Fecha em até 10 s sem tomar a trava consultiva. Cria a linha se faltar. Com a opção, grava `restored`; sem ela, preserva `restored` ou grava `closed`. Sempre incrementa a versão; preserva identificadores e bloqueio existentes | Não, por ser a saída de emergência | Estado |

- **Primeira abertura:** exigir registro único do provisionamento inicial da P4p no host, vinculado ao ambiente, volume e banco originais. Conferir a procedência no inventário de implantação e no roteiro de restauração, sem troca, geração anterior ou pendência. Verificar com o papel de migração ausência de publicações e de histórico de publicação; admitir rascunhos. Nunca emitir essa prova ao restaurar ou repetir migrations. Consumir uma vez pelo protocolo de intenção e recibo. Linha ausente, banco vazio ou `closed` por `close` não bastam. Um `merge` sempre invalida esse caminho para o destino. Para origem comprovadamente inédita, a referência de restauração é uma lista vazia explícita.
- **Origem:** para reabrir sem restauração, exigir linha e geração conferida coincidentes com o registro do host, sem pendência. Em `restored`, identificação divergente ou cópia física marcada, `review` e `open` exigem exatamente as provas da [sucessão](#referência-entre-ciclos): `--origin-list` para a referência exigível e `--origin-lost` só para a perda real registrada, juntos se houver referência e lacuna. Recusar opção indevida, inclusive na abertura inicial. Se o host indicar restauração e o banco negar a pendência, bloquear e reconciliar; não confiar em `closed` recriado nem inferir perda de arquivo ausente.
- **Confirmação:** `--dry-run` mostra plano e código; `--confirm <código>` exige o mesmo plano, concessão, estado, versão, geração, sequência, provas, vetos, lista e revisões. Após as chamadas externas, a transação final de `open` revalida a concessão, depois trava `content_release` com `FOR UPDATE`. Recusa bloqueio, mudança ou linha desaparecida. Só na inicialização comprovada que previa ausência aceita `INSERT` sem conflito. Grava abertura, identificadores atuais, nova geração, recibo e auditoria juntos e encerra a pendência dessa restauração. `close` anterior à conferência invalida o código, mesmo de `closed` para `closed`; se chegar depois da trava de linha, fecha logo após o commit.
- **Revogação (RD11):** fixar o ID da concessão inicial. Em cada transação protegida, inclusive nas etapas do Scriptum, o adaptador do host relê essa mesma concessão da organização com `FOR SHARE` na conexão da escrita, antes de travar política ou conteúdo. Exige `owner` ativo até o commit; outra concessão não serve. A autorização prévia da biblioteca não basta. `revoke-grant` mantém a ordem da P3: organização (`FOR NO KEY UPDATE`), concessão (`FOR UPDATE`), commit; só depois toca na política. A edição não trava a organização.
- **Saída:** uma linha JSON no stdout, `{ ok, command, result }` ou `{ ok: false, error: { code, line?, key? } }`. Código `0`, feito ou simulado; `1`, recusado ou falhou, sem efeito parcial além do indicado; `2`, argumento ou arquivo inválido.
- **Erros:** `invalid_file`, `owner_required`, `not_found`, `conflict`, `slug_changed`, `limit_reached`, `image_missing`, `image_in_use`, `stale_code`, `pending_review`, `media_not_configured`, `unavailable`. Título e texto nunca saem em erro, log ou auditoria.

#### Despacho de mídia (RD11)

Despacho é a entrega síncrona da requisição completa ao transporte HTTP local (por exemplo, `request.end(bytes)` sem escrita prévia). Não é o commit da intenção, uma fila do job, nem a chegada ao R2. Proibir redirecionamento, repetição automática e qualquer reenvio pelo transporte. Para **cada** `PUT` da imagem, `PUT` da marca e `DELETE`:

1. Sob a trava editorial, cumprir RM6, preparar corpo, destino e assinatura e confirmar em transação própria a intenção auditada com ação, UUID da imagem e ID da concessão original. Sem prova do commit, não enviar. A intenção não autoriza retomada automática.
2. Tomar `flock` exclusivo no arquivo de despacho, pelo [padrão da P3](../infra/deploy/state.mts). No mesmo processo que entrega, manter o descritor aberto mesmo se a sessão PostgreSQL cair. Na mesma sessão editorial, abrir transação curta e reler a concessão original com `FOR SHARE` antes de qualquer outra linha. Conferir organização, ator, papel, revogação e validade. Imediatamente antes da entrega, conferir de novo a expiração pelo relógio atual, sem usar o início da transação; na dúvida, recusar.
3. No mesmo trecho síncrono da decisão final, chamar o transporte uma vez, ainda na seção protegida. Guardar a promessa com tratamento de rejeição, sem aguardá-la nem retorná-la pela transação. Encerrar a transação e soltar o `flock` antes de aguardar a resposta. Cada etapa seguinte, inclusive o registro no Scriptum, exige nova autorização pela mesma concessão.

`revoke-grant` toma **o mesmo `flock` antes da organização** e o mantém até o commit da revogação com auditoria. Solta antes do avanço da política. Nunca toma a trava editorial. Limitar a espera pela seção local e as transações curtas; falha ou prazo esgotado interrompe o comando, sem presumir revogação nem quebrar a trava de processo pausado.

A sessão pode cair depois da última leitura sem que o job perceba a tempo. O `flock` ainda impede que a revogação confirme antes da entrega. Perda detectada antes dela impede enviar. Depois da entrega, nem revogação nem falha do commit cancelam a requisição. Em falha de sessão, commit ou resultado incerto, informar a chave e o possível efeito parcial, falhar e parar, sem novo despacho.

#### Arquivo do artigo

UTF-8, até 512 KiB, um idioma por arquivo, com cabeçalho YAML de esquema fechado:

```md
---
locale: en
title: Example title
slug: example-title
excerpt: One sentence for lists and search.
type: article
categories: [architecture]
tags: [queues]
# opcionais: id, seoTitle, seoDescription, noindex
# opcionais juntos na P4m: socialImage, socialImageAlt
---

## First heading

Text with **bold** and a [link](https://example.com).

![Description of the image](media:blog/<uuid>-1600x900.webp "Optional caption")
```

Categorias e tags são slugs já criados nesse idioma. O corpo aceita CommonMark e tabelas do GitHub, limitados aos blocos de RB6. HTML, título de nível 1, 5 ou 6, imagem fora de `media:` e qualquer outro bloco são recusados com a linha. Só no corpo uma imagem sem descrição é decorativa.

Na criação, edição ou tradução, `socialImage` é a chave registrada de RM3, gravada em `seo.imageMediaKey`; `socialImageAlt` é a descrição no idioma do arquivo, gravada em `metadata` junto de `type`. Exigir ambos ou nenhum (`invalid_file` com linha para par inválido). Cada revisão substitui o par inteiro: omitir ambos remove a imagem da nova revisão, sem afetar a publicada. `publish` revalida a revisão indicada e aplica RM6 antes de publicar. Só aceitar imagens a partir da P4m.

### Primeira promoção

O [PR #35](https://github.com/alfredo-petri/portfolio/pull/35) (`4fad5cf5`) integrou o código da CLI. Para ativar os slots ou promover em produção, exigir autorização própria, as [pendências da P3](../aicontext/infraestrutura.md#pendências-obrigatórias-antes-do-uso-em-produção-p3o) resolvidas, o [contrato de manutenção](#conferência-depois-de-restaurar) integrado e o ensaio de restauração com slot promovido no mesmo digest (004, 7.2 e T41). Conferir os digests contra o manifesto final selado da P3u; rótulos e `release_manifest_not_verified` não bastam.

1. Criar os diretórios com `systemd-tmpfiles`.
2. `db:provision-roles`, backup pré-migration e `db:migrate`.
3. `promote api <digest>`, `promote rum <digest>`, `promote web <digest>`, nessa ordem. Só avançar com saída `0` e `status` saudável no digest esperado.

Saída `3` pode vir **depois** da troca, até por falha de outro serviço. Parar, ler `problems` e `status`, conferir slots, digests e saúde, corrigir e repetir a conferência antes de seguir. Não repetir a promoção às cegas.

O rollback faz o contrário: a web volta primeiro. Web nova com API antiga responde `503` no blog, e a Home sai sem artigos. Nas duas direções, conferir também os [pares de RUM](#rum).

### Cache

| Resposta | `Cache-Control` | Servidor |
| --- | --- | --- |
| Assets com hash | Um ano, `immutable` (igual a hoje) | Arquivo |
| Página estática ou sob demanda, feed, sitemap | `public, max-age=60` (igual a hoje) | Dados por até 10 s, em memória (RN9) |
| `404`, inclusive de artigo | `public, max-age=60` (igual a hoje) | Só o resultado da busca por slug, até 10 s |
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

Se a resposta se perder após o commit, manter texto e chave e avisar que a nova tentativa pode gerar outra mensagem. Enquanto o registro existir, reenvio equivalente repete o `202`; com payload diferente, `409`. O expurgo remove registros com **mais de** 24 h, não exatamente às 24 h; a eliminação da mensagem pode removê-los antes. Depois da remoção, até payload idêntico pode iniciar novo envio com a mesma chave. Não repetir automaticamente. Recarregar a página perde texto e chave, de propósito, para não guardar dado pessoal.

### RUM

P4e acrescenta a `page.route` os literais `about`, `experience`, `projects`, `blog`, `blog_post` e `contact`, cada um com `_en` e `_pt_br`. Preserva `home_en`, `home_pt_br` e `not_found` em `web_vitals` e `js_error`. Envelope, limites e campos não mudam. O gateway entra em produção antes de o cliente da P4i emitir os novos valores.

Na promoção e no rollback, observar o HTML efetivamente servido, inclusive SSR, e enviar os dois tipos de evento com seu par exato `(service.version, vcs.revision)` ao gateway ativo. A 004 (§10.3) só admite o par local do descritor e, durante contingência ativa, o par observado do alias congelado. Nunca combinar versão e SHA de releases diferentes nem usar a lista de contingência para slots. Entre trocas independentes, um par fora do contrato recebe `400`; não declarar a transição concluída sem comprovar `200` para o par realmente servido. Divergência persistente bloqueia a promoção.

### Emendas propostas à spec 004

| Seção | Texto vigente | Emenda |
| --- | --- | --- |
| 2 | Morpheus e Scriptum não entram nas imagens | O Scriptum passa a ser dependência de execução, fixada pela tag v0.7.0, em web (só blocos e renderer) e API. Fica instalado, sem uso, na imagem do worker, por `packages/db`. Operações e gateway não o recebem |
| 3.1 | Web sem rede de backend; só o slot ativo recebe conexões novas | A web continua sem rede e ganha o socket de conteúdo. A regra do slot ativo vale para o tráfego do Nginx; leituras do canal podem usar qualquer slot pronto |
| 3.3 | Nenhuma rota sob demanda; nenhum dado da requisição na renderização | Permitidas só as rotas da seção 3 e as entradas de I4. A equivalência entre builds vale para as páginas estáticas comuns |
| 3.4, T33 | HTML idêntico nos quatro modos | Continua valendo nas estáticas. Nas sob demanda, vale para os mesmos dados |
| 5 | Linhas Web, Rede e Réplicas: sem rota SSR nova; sockets `{web,api,rum}`; um slot com tráfego novo | Rotas da seção 3; acrescenta `content/{a,b}.sock`; exceção do canal para o slot ativo |
| 6.1 e validador do Compose | Inventário fechado de variáveis, montagens e sockets | Acrescenta a [configuração](#configuração). Em `infra/compose/validate.mts`: montagem de `/run/portfolio/content` nos slots da API e, somente leitura, nos da web; mais de um socket por serviço; variáveis da web; job `content` com gate e arquivo por comando; rótulo da imagem de teste recusado |
| 6.1, 6.4, 8.2 e 11.2 | Quatro logins de banco | Acrescenta `portfolio_editor`, sua matriz de privilégios e sua senha no provisionamento, no pacote `config/` e na restauração |
| 6.2 | Prontidão e privilégios | A API confere também as migrations do Scriptum; o worker não. Acrescenta a matriz da seção 4, inclusive a leitura de `app.content_release` pelo backup, e o fechamento dos dois pools em paralelo |
| 6.3, P2-OP-02 | `revoke-grant` termina após gravar a revogação | Na P4m, serializa a revogação com o despacho local. Em transação seguinte, avança a versão da política do Scriptum e só então sai com 0. A restauração não precisa: não há comando editorial em execução |
| 8.1, 8.2, T41 | Contagens de `app`, `auth` e `pgboss`; roteiro da P3x | Acrescenta `scriptum` e `app.content_release`, baseline versão 2, prova de manutenção nas duas topologias, barreira editorial, `restored` no `merge` e [conferência](#conferência-depois-de-restaurar) |
| 7.1, 10.2 | E2E nas imagens de release; Lighthouse no build estático e no digest real atrás do Nginx | Mantém essas provas. `ci` exige também o [job da imagem de teste](#imagem-real-e-imagem-de-teste), RF1, RF2 e comparação por página. A imagem de teste só supre páginas ou estados ausentes da real; nunca é publicada |
| 10.2, 10.3 | Três rotas de RUM; orçamento da Home | Novas rotas e orçamentos por página; o teto da Home não muda |

Nenhuma emenda publica porta TCP, dá rede à web, reduz verificação de backup ou altera eliminações.

## 6. Contato: o que é reaproveitado

A P2 e a P3 já entregam validação, idempotência, limites de envio, eliminação e logs sem dado pessoal. A P4 só cria a tela.

**Ativação (D3):** a API já lista mensagens, mas ainda não há tela nem aviso de chegada. Manter o formulário desligado em produção até um usuário autorizado conseguir ler as mensagens no `/admin` e haver aviso completo validado nos idiomas de envio. A comprovação da leitura é prévia à ativação; a página pública não consulta o admin. Ensaiar RC2 com conteúdo fictício em ambiente isolado. A retenção descrita deve refletir a [eliminação manual](../aicontext/modulos/contato.md#envio-e-administração); as 24 h da idempotência não são prazo de guarda da mensagem.

## 7. Acessibilidade e desempenho

**Acessibilidade (WCAG 2.2 AA, nos dois temas e idiomas):**

- **RA1.** Um `h1` por página, títulos sem saltos, marcos semânticos e nome acessível em toda região rolável. *(navegador)*
- **RA2.** Tudo operável por teclado, foco visível de 3:1 e nunca encoberto, alvos de ao menos 24 × 24 px. *(navegador)*
- **RA3.** Erros de formulário com `aria-invalid` e `aria-describedby`, resumo anunciado e `autocomplete` em nome e e-mail. *(navegador)*
- **RA4.** Texto a 4,5:1, inclusive código e datas; links reconhecíveis sem depender de cor. *(navegador)*
- **RA5.** Sem perda de conteúdo a 320 px de largura e a 200% de zoom. *(navegador)*
- **RA6.** `prefers-reduced-motion` reduz animações e desliga rolagem suave. *(navegador)*
- **RA7.** Na [direção alpina](../aicontext/design-system.md#direção-alpina-da-p4), a abertura da Home mostra uma trilha com marcos até o cume de uma montanha nevada junto à apresentação (RG7, RH1). Retomar o motivo discretamente em Experiência e Projetos e concluir em Contato. Animação breve e finita na abertura, independente da rolagem, sem adiar leitura ou interação. Com `reduce` ou animações desativadas, exibir a composição final desde o início. Reservar espaço; a decoração não exige JS, não recebe foco, não intercepta controles nem transmite informação exclusiva. *(navegador)*

**Desempenho:**

| ID | Meta | Medição | Teste |
| --- | --- | --- | --- |
| RF1 | Lighthouse mobile ≥ 95 em desempenho e acessibilidade; CLS de laboratório 0 | Método da spec 004 (10.2), inclusive no build estático. Nas duas imagens atrás do Nginx: Home, Sobre, Experiência, Projetos, lista, artigo de referência e Contato, nos dois idiomas. Três execuções por página; **todas** precisam cumprir | navegador |
| RF2 | JS com gzip: até 105.624 bytes em Home, Sobre, Experiência, Blog e artigo; 107.672 em Projetos; 150.000 em Contato | Soma dos scripts carregados, com RUM ligado. Na imagem de teste, todas as páginas. Na real, só as que existem; a Home existe sempre. O relatório diz quais ficaram sem medição na real | Node, navegador |
| RF3 | Montagem da lista no canal: p95 ≤ 600 ms. Página no socket da web, até o último byte: p95 ≤ 100 ms a quente e ≤ 800 ms a frio. Memória da web ≤ 110 MiB | Imagens reais com os limites do Compose e, no banco, 300 artigos por idioma de 30 KiB e 20 termos. Páginas: Home, lista, lista filtrada e artigo. A quente: 200 requisições em sequência, depois de uma de aquecimento. A frio: 30, cada uma após reiniciar a web, sem esperar os 10 s do cache. p95 é o valor na posição `⌈0,95·n⌉`, sem descartar amostras | banco, Docker |

**Artigo de referência:** 1.500 palavras, 5 blocos de código, 1 tabela e, depois da P4m, 2 imagens.

**Quando medir:** manter a P3 no digest real (inclusive `/` e `/pt-br` com RUM) e no build estático. Da P4r em diante, RF1 e RF2 nas páginas já entregues de cada imagem. Registrar ausências na real; na de teste, exigir cada página desde a fatia que a cria e formulário na P4l. RF3: montagem na P4g, páginas na P4j, Home com artigos na P4k. Na P4o repetir a matriz integral do escopo aprovado.

**Amostras:** esperar prontidão, inclusive após cada reinício, sem aquecer a rota medida a frio. Exigir `200` e conteúdo esperado para página, idioma, filtro e estado. Erro, redirecionamento, página vazia indevida ou amostra faltante reprova a rodada; não descartar nem substituir. Registrar versão, digest quando aplicável, ambiente, método e resultados no PR. Se a meta falhar, parar a fatia e rever os números (web: 128 MiB e 0,25 CPU).

**Acompanhamento depois do corte, sem bloquear integração:** p75 de LCP ≤ 2,5 s, INP ≤ 200 ms e CLS ≤ 0,1, pelo RUM, já ligados ao alerta `rum-limits`.

## 8. Matriz de testes

Cada linha começa com um teste que falha. A natureza diz do que ele precisa; os nomes dos projetos e os shards são definidos fora desta spec.

**Node:** funções, HTML renderizado, builds e servidores em processo. **DOM:** componente React em DOM simulado. **banco:** PostgreSQL 18 real. **Docker:** imagens, topologia, MinIO e `pg_dump`. **navegador:** Playwright sobre as imagens de release, com a web real ou a de teste.

Separar as naturezas por arquivo e distribuir a prova pelas fatias que entregam cada comportamento. Seguir os [projetos e a CI](../aicontext/testes.md#projetos-e-ci), inclusive a prova do navegador efetivo. Para a base normal da `main`, exigir inventário da base exata e última tentativa verde do evento de push mais recente para aquele SHA, conforme [releases](../aicontext/releases.md). A suíte completa roda no GitHub; `ci` decide a integração.

| ID | Verificação | Cobre | Fatia | Natureza |
| --- | --- | --- | --- | --- |
| CA-01 | Caminhos e equivalentes por ID; simular ambos, só `en`, só `pt-BR` e nenhum. Canonical próprio, `alternates` absolutos só para versões publicadas, `x-default` só se houver inglês. Destino de saída não vira tradução | RG1, RG5, RX1, RX2 | P4a | Node |
| CA-02 | Com e sem JS, `aria-current`, links publicados, destino e aviso de RG3. Nas Homes e depois com menus assimétricos, percorrer Tab e Shift+Tab: primeiro foco no salto para `main`, alternador no mesmo ordinal nativo nos dois idiomas, sem controles artificiais | RG2, RG3, RA2 | P4a, P4b, P4c, P4d, P4j, P4l | navegador |
| CA-03 | Aceitar mínimos, opcionais ausentes, canais e links profissionais distintos por idioma e `null` localizado. Recusar com caminho do campo: idioma omitido, obrigatório ausente, ID ou slug duplicado no escopo, `javascript:`, chave extra, foto ou imagem social fora de `site/` ou sem alt válido, aviso parcial ou em branco. Período `2024`, `2024-03`, mês 13, fim antes do início, precisões diferentes no mesmo ano, futuro e `null` | RG4, RG5, RE2, RC1, RC8, RM3, RX1 | P4a | Node |
| CA-04 | Build sem material pessoal nem acesso às fontes da pesquisa: preservar Homes e 404, listar ausências sem publicar marcadores. Catálogos com chaves iguais e textos não vazios. Sem página local, nenhum link de menu, par de SEO ou entrada no sitemap para ela | RG5, RG6, RG7 | P4a | Node |
| CA-05 | Build padrão sem variáveis: nenhuma rota sob demanda, formulário, CSP ou RUM; `/blog` é `404`; Home sem artigos | RN1, RH3, RC2 | P4a, P4i | Node |
| CA-06 | Build Node: Home e Contato da P4d sob demanda, inclusive Contato sem canais nem formulário respondendo `404`; no padrão, Home estática e Contato apenas com canais. Com formulário desligado, comparar todas as estáticas comuns: HTML igual, salvo metadados de versão e indexação. Ligá-lo sem canais só pode acrescentar o link de Contato ao menu dessas páginas no idioma habilitado, inclusive sem JS | RN1, RC1, RH3, RG2 | P4i, P4l | Node, navegador |
| CA-07 | Página sob demanda expõe versão, SHA e canonical do descritor, sem `noindex`, com o ambiente de execução limpo | RN2, RX1 | P4i | Docker |
| CA-08 | P4d: título sem perfil, apresentação com percurso até o cume sem exigir biografia ou especialidades, ordem e limites de RH1 apenas com itens do idioma, contato ao final quando disponível. P4k: 0, 1 e 4 artigos exibem respectivamente 0, 1 e 3; canal ausente, lento e com erro: `200` sem a seção em até 2 s | RG7, RH1, RH2, RA7 | P4d, P4k | Node, navegador |
| CA-09 | Sobre sem biografia: `404`; com biografia, funciona sem opcionais. Conferir foto com alt local, medida de leitura e links profissionais só no idioma autorizado, independentes dos canais. Experiência: só itens do idioma, `404` sem nenhum, ordem, período aberto, só ano, `datetime` exato, âncoras iguais para o mesmo ID. Marcos não substituem datas ou resultados | RS1, RE1, RE2, RG5 | P4b | DOM, navegador |
| CA-10 | Projetos: `links: {}` sem botões vazios, destaque conforme `featured`, filtro com e sem resultado, tecnologia inválida, sem JavaScript, itens só no outro idioma com e sem página neste. Arte não oculta filtros nem altera a grade | RP1, RP2, RP3, RP4 | P4c | DOM, navegador |
| CA-11 | **Rascunho nunca aparece.** Usar sentinelas fictícias distintas em rascunho, revisão, aprovado, nova revisão ainda não publicada, tradução pendente e artigo retirado, inclusive em SEO e alt. Nenhuma aparece em artigo, lista, busca, filtro, Home, feed, sitemap, alternates, dados estruturados, erro, log ou resposta do canal. Conferir também a versão publicada esperada | RB1, RB2, RB9, RD8, RX1, RX3, RX4, RX5 | P4g, P4j, P4k, P4m | banco, navegador |
| CA-12 | Publicar, atualizar, retirar e republicar com processos no ar: visível em até 10 s, sem reinício; cache de 60 s. Intercalar outro artigo. Atualização só em `pt-BR` preserva posição e início e muda atualização; retirada remove a versão e republicação a traz à frente com novas datas. Inglês intacto. Cruzar porta, artigo, lista, Home, JSON-LD, RSS (data, posição e GUID) e sitemap (`lastmod`); testar empate e precisão do cursor | RB1, RB5, RB8, RX3, RX4, RX5 | P4g, P4j, P4k, P4n | banco, navegador |
| CA-13 | Lista vazia em um e nos dois idiomas, com status, cache, menu e sitemap; paginação, `page` inválida, busca com acento e com 101 caracteres; categoria, tag e ambas com busca. Slug homônimo por tipo e idioma, inexistente e sem uso: em cache frio conferir resolução pública e zero `listPublished` se faltar termo; em cache quente reutilizar o resultado. Reter a resposta por mais de 200 ms. Com e sem JS, usar teclado e conferir `GET` de documento, título, acesso aos resultados, vazio e nova tentativa após erro (leitor de tela em CA-34). Se houver atualização sem navegar, conferir anúncio de espera e desfecho sem perda de foco | RB1, RB2, RB3, RB4, RX6 | P4g, P4q, P4j, P4k | Node, banco, navegador |
| CA-14 | Artigo com todos os blocos de RB6, sem imagem; tempo de leitura e sumário nos limites; bloco desconhecido afeta só aquele artigo. A imagem é testada em CA-33 | RB5, RB6, RB7, RB10 | P4j | Node, navegador |
| CA-15 | Mesmo slug, IDs iguais ou distintos: `200` local; só mesmo ID pareia, inclusive com slugs distintos. Publicado sem equivalente: avisar e apontar à lista do outro idioma, sem `hreflang` de tradução. Ausente aqui e publicado lá: `404` com sugestão neutra, título e `lang`; rascunho, retirado ou inexistente lá: sem sugestão. Falha local sem prova de ausência: `503`; falha só na sugestão: `404`; canal fechado: `503` | RB9, RB9b, RG3, RX1 | P4j | banco, navegador |
| CA-16 | Título, resumo, código, link, termo e descrição de imagem com HTML, aspas e `</script>` não executam nem quebram HTML, tags sociais, JSON-LD, feed ou sitemap | RB6, RX1, RX4, RX5 | P4j, P4k, P4m | Node, navegador |
| CA-17 | P4a: sitemap a partir do registro, imagem sem `content/` com lista correta, sitemap `404` fora de produção no contêiner. P4b: `/about` e `/pt-br/sobre` nos dois builds, com e sem par. P4i: manter no sitemap a Home e, conforme RC1, Contato após a conversão. P4k: validar feeds e sitemaps, excluir artigos `noindex`; canal indisponível dá `503` nas rotas de blog, feed e `sitemap-posts.xml`, preservando Home e sitemap das demais páginas | RX3, RX4, RX6, RG5 | P4a, P4b, P4i, P4k | Node, banco, Docker, navegador |
| CA-18 | Cada resposta e perda após commit. Com relógio controlado e mesma chave, testar payload igual e alterado: até 24 h inclusive ou mais tarde sem expurgo, `202` original ou `409`, uma mensagem. Expurgar com 24 h exatas (mantém) e depois (remove); repetir com eliminação antecipada. Após remoção, em casos separados, ambos podem gerar novo ID. Conferir aviso de duplicação possível, texto preservado e nenhuma repetição automática | RC3, RC4, RC5, RC7 | P4l | DOM, banco, navegador |
| CA-19 | P4d: canais só em um idioma, links profissionais só no outro; conferir Home, Contato ou `404`, navegação, equivalentes e sitemap. P4l: na mesma imagem de teste, chave ausente, desligada e ligada com aviso completo em um idioma e `null` no outro. Conferir os quatro textos localizados junto ao botão; ligado sem aviso, evento e só canais ou `404`. Repetir sem canais e conferir sitemap. Antes de hidratar e sem JS, nenhum envio por URL. Conferir no roteiro de ativação que a API sozinha não satisfaz D3 | RC1, RC2, RC6, RC8, RX3, RG2, RG3 | P4d, P4l | Node, navegador |
| CA-20 | Sentinelas do contato e da busca ausentes de URL (só o contato), armazenamento, RUM, logs, spans e métricas | RN6, RN8, RC6 | P4j, P4l | navegador |
| CA-21 | Pacote do Contato sem módulos de Node, banco ou acesso | RC3, RF2 | P4l | Node |
| CA-22 | CSP sem violação em todas as páginas, temas, ilhas, formulário e RUM; script injetado é bloqueado; demais cabeçalhos presentes | RN4 | P4i, P4l | navegador |
| CA-23 | Cookie, `Authorization`, `Host` e IP forjados não mudam o HTML; `POST` em página dá `405`; nenhum `Set-Cookie`; quatro modos iguais | RN3, RN7 | P4i | Docker |
| CA-24 | P4e: em `web_vitals` e `js_error`, aceitar os 3 literais antigos e os 12 novos; caminho, slug, busca, filtro e valor desconhecido dão `400` sem eco, registro ou exportação. P4i: comprovar RUM em página estática e sob demanda, inclusive sem `client/index.html`. Na promoção e no rollback, observar pares reais antes, entre e após as trocas; `200` só para pares autorizados pela 004, `400` para os demais, inclusive cruzados, sem vazamento. P4j: lista e artigo sem dados da URL | RN2, RN5, RN6, RN8 | P4e, P4i, P4j | Node, Docker, navegador |
| CA-25 | Migração em banco vazio, sobre a versão atual, repetida, simultânea e interrompida; sem as tabelas, API em `503` e worker em `200`; imagem anterior funciona no banco novo | RD1 | P4f | banco |
| CA-26 | Catálogo igual à seção 4 por tabela, coluna e verbo, para mais e para menos. Cada comando com login real, inclusive rascunho com proposta pendente. Conferir `RETURNING last_position` no contador e `INSERT` puro em `events`. Em eventos, transições e histórico, somente `INSERT`, inclusive identidades; negar leitura até de `id` e `position` dos eventos. Negar ao editorial `UPDATE` de `revoked_at`, contato, sessões, filas e DDL; à API e ao worker, escrita de conteúdo. Contagens e `pg_dump` pelo backup, incluindo `app.content_release` | RD2 | P4f, P4g, P4n, P4p, P4m | banco |
| CA-27 | Backup e restauração com artigos nos dois idiomas; backup pré-migration com a imagem nova e banco ainda sem `scriptum`; baseline versões 1 e 2; alvo com `scriptum` não é vazio; contagem divergente falha | RD3 | P4f | banco, Docker |
| CA-28 | Após backup, pausar retirada antes do commit. Com a manutenção de CA-45, barrar nova edição, esperar a retirada e exportar sem o artigo. Até o isolamento, inclusive após queda, nenhuma outra edição confirma; `close` e revogação funcionam. Retomar com o mesmo ID; lista trocada ou ID alheio bloqueiam. No destino, página, busca, feed e sitemap não expõem conteúdo antes da conferência. Executar os [ciclos encadeados](#ciclos-de-ca-28-e-ca-46); conferir auditoria, perda total e eliminações `pending`, `done`, `denied` como na P3 | RD4, RD9 | P4p, P4m | banco, Docker |
| CA-29 | Conexões derrubadas durante o `BEGIN`, uma a uma, em número maior que o dobro do pool: depois, 4 leituras simultâneas ainda são atendidas. Com o pool preso, contato e prontidão respondem | RD5 | P4g | banco |
| CA-30 | Com a web real: promoção, drenagem, rollback e queda da API sob leitura contínua, sem erro enquanto houver slot pronto; um slot que responde `503` ou trava leva ao outro dentro dos 2 s da página, mesmo com o cache vazio; web nova com API antiga e o inverso | RD6 | P4i | Docker |
| CA-31 | Canal nos dois slots: só o UID da web conecta; sem contato, autenticação, administração ou TCP; validador recusa variável, montagem ou slot errado. Promoção: sem contrato de manutenção, ensaio ou digest correto, bloquear. Simular troca efetiva com saída `3` por outro serviço e provar que não se promove o próximo nem se repete a troca | RD6, RD8 | P4h | Node, Docker |
| CA-32 | Artigos e termos: saída, códigos, auditoria, sem `owner`, código vencido, slug alterado, revisão antiga, tradução, 301ª publicação e falha entre aprovar e publicar. Markdown: blocos, linha da recusa e campo extra. Revogar entre autorização e transação do Scriptum impede escrita; repetir após falha no avanço da política. Na P4m, criar, editar, traduzir e remover o par social; rejeitar campo isolado, texto em branco e chave não registrada. Uma revisão não muda a imagem pública antes de publicada | RD7, RD8, RD11, RB11, RX1 | P4n, P4m | Node, banco |
| CA-33 | Upload: tipo falso, EXIF, limites, colisão, falha do R2 e sem `R2_*`. Conferir origem, isolamento da credencial e acesso público de leitura. Remoção em uso recusada; sem uso, marcada antes de apagar. Com revisão corrente aprovada e apta a publicar, apagar a imagem ainda registrada e em cache: exigir `image_missing` e nenhuma publicação. Em controle idêntico com imagem presente e sem marca, publicar. Repetir com referência só no corpo e só na imagem social, inclusive em CA-47. Figura informativa com alt local, decorativa com alt vazio; sem objeto ou sem `R2_PUBLIC_URL`, sem deslocamento. Marca vazia, sem listagem pública; credencial ausente dos demais serviços | RM1, RM2, RM3, RM4, RM5, RM6 | P4m | banco, Docker, navegador |
| CA-34 | Em todas as páginas e estados, aplicar o [roteiro de acessibilidade e movimento](#roteiro-de-acessibilidade-e-movimento) nos dois temas e idiomas. Conferir a composição alpina desde a fatia que entrega cada superfície | RA1, RA2, RA3, RA4, RA5, RA6, RA7 | Cada fatia com página | navegador |
| CA-35 | RF1 e RF2 conforme seção 7 desde cada entrega, incluindo build estático em RF1. Medir também com a composição alpina presente. Relatório com ausências na real e todas as amostras. Página de erro rápida ou `200` sem o conteúdo esperado reprova | RF1, RF2 | P4r, cada fatia com página, P4o | Node, navegador |
| CA-36 | Sem linha, `closed`, `restored`, outro cluster ou OID: `409`; ilegível: `503`. P4n prepara rascunho; entrada real sem proteção recusa `publish` e `withdraw` sem efeito, inclusive após rollback. Primeira abertura só com prova inédita; reuso, linha sumida, conflito ou código vencido recusam. `merge` exige conferência mesmo com backup antigo sem linha ou no mesmo banco. Cópia física aberta, IDs iguais: `close --restored`, depois `close` comum, ainda `restored`; `open` sem conferência ou com opção indevida falha. `close` e `export` sem `owner`. Pausar `open`, `publish` ou `remove`: `close` termina em até 10 s e invalida `open`; após a trava de linha, fecha em seguida | RD9 | P4g, P4n, P4p, P4m | banco, Docker |
| CA-37 | Cliente com sockets falsos: ausente, recusado, cortado, `503` e travado levam ao outro slot; `409` e `404` não. Cache: prazo contado do início de uma busca lenta; renovação antecipada; busca que passa dos 2 s da página e atende o visitante seguinte; 8 MiB respeitados com artigos no tamanho máximo; uma só tentativa em 2 s após falha; buscas simultâneas viram uma | RN9, RB8, RD6 | P4q | Node |
| CA-38 | `SIGTERM` com os dois pools presos e uma lista em montagem: saída `0` em até 4 s, sem erro não tratado | RD10 | P4g | banco |
| CA-39 | 300 artigos: listas gerais completas em cache, slug desconhecido sem busca direta. Com 301 por fixture: `complete: false` até o chamador, evento e o mais antigo acessível. Cruzar listas completas, incompletas, lentas e indisponíveis: artigo local `200`; repetir slug ausente em paralelo e antes dos 10 s dá no máximo uma busca direta por idioma em cache frio, sem expulsão. Conferir pausa após falha, limite simultâneo, cancelamento na página seguinte, duas conexões livres e os [limites do canal](#limites-de-ca-39) | RB3, RB9, RB9b, RB11, RD5, RN9 | P4g, P4j, P4q | Node, banco |
| CA-40 | Imagem de teste recusada em `production`, descritor, manifesto, OCI e Vercel; real sem marca nem texto fictício. Comparar estados equivalentes e medir formulário exclusivo separadamente. Omitir estado comum ou alterar, acrescentar ou remover script nele reprova. `ci` exige o job de medição e recusa resultado ausente, pulado, cancelado ou falho, sem dispensar o inventário e as provas do #41 | RG8, RF1, RF2 | P4r, P4l | Node, Docker, navegador |
| CA-41 | RF3 com 300 artigos por idioma no digest real, incluindo resolução e leitura do filtro a frio com 20 termos distintos por artigo. Conferir prontidão a cada reinício, resposta e amostras; Home com artigos desde a P4k | RF3 | P4g, P4j, P4k, P4o | banco, Docker |
| CA-42 | JSON-LD válido nos dois idiomas: `WebSite` na Home, `Person` em Sobre, `BlogPosting` no artigo com datas e idioma. Omitir campos ausentes, inclusive autoria não informada. Conferir imagem social conforme RX1 e imagem no JSON quando disponível. Mesma chave, descrições distintas; ausência em um idioma não herda a outra. Na P4m, conferir o par da revisão publicada, recusar par inválido na leitura e provar que o canal não entrega `metadata` genérico | RX1, RX5 | P4a, P4b, P4d, P4g, P4j, P4k, P4m | Node, banco, Docker, navegador |
| CA-43 | Pausar `open` antes da transação final e no bucket: revogar termina antes de soltar a espera; mesmo com novo `owner`, a confirmação falha e o canal fica fechado. Inverter: com a concessão já travada, a escrita confirma antes da revogação, sem deadlock. Repetir nas etapas de publicação e mídia. Para cada `PUT` (imagem e marca) e `DELETE`, testar as duas ordens e as falhas abaixo | RD11 | P4n, P4p, P4m | Node, banco, Docker |
| CA-44 | Conferir paridade dos inventários e montagens reais por job e comando. Recusar job omitido ou extra, gate ausente, arquivo extra, link, entrada gravável, troca de UID e montagem de `$WORK`; o job não lê outros arquivos da restauração. Na P4m, provar exclusão entre os dois jobs e recusar trava ausente, trocada ou gravável | RD7 | P4n, P4p, P4m | Node, Docker |
| CA-45 | T41 no Compose anterior e com slot promovido pela CLI, outro drenando, órfão e reinício. Disputar manutenção com CLI, timers e jobs; simular inspeção falha, queda e reboot. Sem prova, nenhuma exportação final. Com prova, tentar confirmar eliminação nos dois slots após o lote e até o isolamento: nada confirma, o worker não volta e nenhuma mensagem eliminada reaparece. Conferir cobertura, backup final e restauração. Mesmo com origem perdida desde o início e sem exportação, barrar partida e exigir saída de job de mídia sem sessão; despachos anteriores seguem CA-47 | RD4, RD9, RD11 | P4p, P4m | banco, Docker |
| CA-46 | Interromper abandono antes e depois de `leave_host`, na subida da origem e após limpar o bloqueio. Com origem que não sobe, encadear A → B → C, queda antes e depois de cada transferência e novo abandono. Reconciliar o ID efetivo sem intervalo livre, recusar roteiro antigo, bloqueio alheio e identidade trocada. Exercitar os ciclos e a fronteira de `$DONE` abaixo nas duas topologias de CA-45 | RD9 | P4p | banco, Docker |
| CA-47 | Recusar remoção de foto e imagem social `site/` antes de despachar. Reter `DELETE` após despacho, perder a sessão, restaurar backup anterior. Mesmo com `HEAD` positivo, `publish` e `open` recusam a referência e `review` aponta a pendência. Soltar `DELETE`: falta listada, abertura permitida, republicação recusada. Reter o `PUT` da marca: queda, revogação, conflito, erro e timeout; sem prova não há `DELETE`. Após leitura negativa, concluir o `PUT` antes e depois do commit de `publish` ou `open`: na retomada revalidar uso, zero `DELETE` com referência viva só no corpo ou só na imagem social. Repetir sem uso e com nova autorização não reutiliza a chave | RM3, RM6 | P4m | banco, Docker |

### Limites de CA-39

- Com 300 artigos e 20 tags exclusivas por artigo (UUID, nome e slug ASCII de 200 bytes), demonstrar que `{ items }` do catálogo excederia 2 MiB. Resolver o último termo e um ausente; repetir nos limites de 32 tags e 8 categorias. Nenhum catálogo no fio. Trocar localização, publicar e retirar entre resolução e leitura e entre páginas: fotografia coerente ou falha, sem mistura, omissões ou duplicatas.
- Medir resumos, envelope e detalhe nos máximos, com slug de 200 caracteres, UTF-8 multibyte, aspas, barras e controles escapados; comparar após decodificar. Injetar truncamento, contagem falsa, excesso de bytes, codificação inválida, falha de `listTerms` e ausência de `complete`. Sem resposta íntegra do outro slot, não guardar negativa nem lista defeituosa; manter a busca direta de RB11. Medir também o filtro frio completo em CA-41.

### Ciclos de CA-28 e CA-46

- A publica X, Y e Z, faz backup, retira X e corrige Y só em `pt-BR`. A → B conclui `$DONE` sem `open`. B → C e novo ciclo, restaurando backups de A e de B: X continua proibido; Y antigo exige retirada ou aceite individual só em `pt-BR`. Repetir retirando Z em B, inclusive antes de perder B. `publish` recusado até conferir. Uma abertura confirmada cria nova referência; repetir a restauração após republicação autorizada.
- Cair antes e depois de persistir intenção, confirmar no banco e consolidar no host; disputar a captura com a edição, repetir a reconciliação e tentar reutilizar o plano. Abandonar com e sem transferência; limpar `$WORK` só quando permitido e comprovar retenção independente. Nenhum aceite implícito, veto perdido ou geração dupla.
- Perder a origem após prova final válida, antes dela com e sem prova herdada e em ciclo já marcado por perda. Recusar declaração indevida. Simular prova esperada ilegível, ausente, truncada, antiga e trocada: canal fechado, demais serviços recuperáveis após os gates. Distinguir falha na exportação obrigatória com origem acessível, que impede a troca. Repetir com backup anterior à linha e confirmar que `close` não habilita inicialização.

**Fronteira de CA-46:**

- Antes da troca, retomar `release` com configuração já em `$NEW`: exigir isolamento sem `before_switch`. Recusar `$OLD` sem isolamento ou ausente com `LOST=no`. R2 indisponível não autoriza declarar perda. Após declarar `LOST=yes`, fazer `$OLD` voltar ou falhar a inspeção: nem troca nem abandono, sem ligar ou apagar a origem. Com ausência comprovada e demais garantias satisfeitas, permitir a troca.
- Cair logo após `$DONE` e durante a subida. Simular desaparecimento e retorno de `$OLD`; impedir qualquer consulta a ele por `release`. Mesmo após reboot, só `$NEW` próprio e verificado recebe escritas. Trocar ciclo, volume ou prova de `verify` impede a retomada. Recusar abandono e declaração de perda; conferir canal fechado, evidência da ausência antes do registro e descarte pendente se já registrada a origem.

**Ordens de CA-43:** contar entregas no transporte local por etapa, com resposta retida.

- Pausar após o commit da intenção, antes do `flock`. Revogar e só então soltar: zero entregas, mesmo com outra concessão. Expiração ou falha da auditoria também impede a entrega.
- Entregar primeiro: a revogação termina com a resposta ainda retida. Só a chamada entregue pode concluir depois; nem próximo despacho nem registro da imagem. Injetar redirecionamento, erro e timeout: nenhum reenvio.
- Pausar entre a última leitura e a entrega e derrubar a sessão no servidor. Mesmo sem notificação ao job, a revogação não confirma dentro da seção. Com perda detectada ou prazo de validade vencido antes de entregar, zero chamadas. Falha do commit após entrega: intenção preservada, efeito incerto informado e nenhuma continuação.

### Roteiro de acessibilidade e movimento

- **CA-34:** axe, teclado, foco não encoberto, alvos e contraste medidos no navegador em celular, tablet e desktop. Incluir 320 px, textos longos e ausência de rolagem horizontal da página. Registrar no PR o roteiro humano de leitor de tela e zoom de 200%. Conferir `colorScheme` antes da hidratação e na troca de tema, abertura por teclado do menu com foco no primeiro item habilitado e retorno por Escape. Manter a regressão de hidratação do #44.
- **RA7:** verificar percurso até o cume, referências discretas nas demais superfícies e leitura sem sobreposição. Conferir o término da animação, sem repetição ao rolar; com `reduce` desde a carga e com animações desativadas, conferir a cena final imediata. Sem JS, preservar composição e navegação. Sem decoração, preservar todas as informações e ações. Incluir as páginas com arte nas medições de CA-35.

### Primeiros testes a falhar

- **P4a:** em `routes.test.ts`, "omits the Portuguese alternate when a page exists only in English". O registro atual sempre emite os dois idiomas; comprovar a divergência por asserção antes de migrar os consumidores.
- **P4e:** em `apps/rum-gateway/src/rum/contract.test.ts`, um evento válido com `blog_post_pt_br` deve passar. Hoje a lista fechada só admite Home e 404. Manter a recusa de um caminho bruto no mesmo campo.

## 9. Plano em fatias

Cada fatia é um PR com testes, guias e changeset próprios, e mantém verde o build da Vercel. A coluna **Fatia** da matriz diz quem entrega cada verificação. "Produção" diz quando o visitante percebe a mudança.

| Fatia | Entrega | Depende de | Arquivos principais | Produção |
| --- | --- | --- | --- | --- |
| **P4a** Rotas e conteúdo | Registro, equivalentes, navegação, schemas, arquivos vazios; lista de páginas gerada no build | — | `apps/web/src/{i18n,content,components,layouts,server}`, `apps/web/content` | Sem mudança visível |
| **P4r** Imagem de teste | Conteúdo fictício, segunda imagem, barreiras, job próprio da CI e Lighthouse nela | P4a | `apps/web/test/content`, `docker`, `.github/workflows/ci.yml`, `scripts/release-*` | Nunca vai ao ar |
| **P4b** Sobre e Experiência | RS e RE | P4r | `apps/web/src/{pages,features/profile}` | Vercel, com o texto aprovado |
| **P4c** Projetos | RP | P4r | `apps/web/src/features/projects` | Vercel, com o texto aprovado |
| **P4d** Home e Contato estáticos | Seções da Home, abertura alpina e canais diretos | P4b, P4c | `apps/web/src/{pages,features}` | Vercel, com o conteúdo autorizado |
| **P4e** Rotas de RUM no gateway | Lista fechada ampliada | — | `apps/rum-gateway/src/rum` | Depois do corte |
| **P4f** Scriptum no banco | Schema, migração, privilégios dos papéis atuais, prontidão da API, backup e restauração | PR #36 | `packages/{db,operations}`, `apps/api/src/health` | Depois do corte |
| **P4g** Leitura editorial | Política, registro de blocos, canal opcional na API, trava com privilégios de API e backup, encerramento, medição da lista | P4f | `packages/{content,access,db}`, `apps/api` | Canal desligado |
| **P4h** Canal na infraestrutura | Diretório, ACL, Compose, validador, ambientes da CI e as duas variáveis no mesmo PR; ordem de promoção | P4g; ativação sujeita à seção 5 | `infra/{compose,tmpfiles.d,deploy}`, `scripts/release-e2e*`, configuração de `apps/{api,web}` | Depois do corte |
| **P4q** Cliente do canal | Cliente, troca de slot, cache e pausa, sem nenhuma rota | P4g | `apps/web/src/server/content` | Sem mudança visível |
| **P4i** Web sob demanda | Converter Home e Contato da P4d só no Node, `build-info`, cabeçalhos, RUM | P4d, P4r, P4e, P4h, P4q | `apps/web/src/{server,site,rum}`, `astro.config.ts`, `docker` | Depois do corte |
| **P4j** Blog | Lista, busca, filtros, artigo, estados, medição de tempo e memória | P4i | `apps/web/src/features/blog` | Depois da P4p |
| **P4k** Descoberta | Feed, sitemap de artigos, JSON-LD, artigos na Home | P4j, P4d | `apps/web/src/{server,components,features}` | Depois da P4p |
| **P4l** Formulário | Tela, chave, estados, aviso e `CONTACT_FORM_ENABLED` | P4d, P4i | `apps/web/src/features/contact`, `packages/contact`, `infra/compose` | Depois do corte e de D3 |
| **P4n** Comando editorial | `content-post`, login `portfolio_editor`, job, trava e consulta do bloqueio, revalidação e revogação; senha nova em `config/` e no roteiro | P4h | `packages/{content,db,operations}`, `infra/compose`, guia de infraestrutura | Após o corte, só preparo e consulta |
| **P4p** Abertura do canal | `content-channel`, proteção de `publish` e `withdraw`, barreira, referência entre ciclos, `restored` no `merge`, `verify`, retomada e abandono | P4k, P4n, contrato de manutenção integrado da P3 | `packages/{content,operations}`, `infra/compose`, guia de infraestrutura | Permite abrir o blog após o corte autorizado |
| **P4m** Mídia | `MediaStorage`, bloco de imagem, imagem social do artigo, `content-media`, trava comum com `revoke-grant`, marca permanente e conferência na publicação e no restauro | P4j, P4n, P4p | `packages/{media,content,db}`, `apps/web/src/features/blog`, `infra/{env,compose}`, guia de infraestrutura | Após os pré-requisitos de D2 |
| **P4o** Fechamento | E2E completo, repetição das medições, roteiro humano, guias | Todas | `apps/web/e2e`, `scripts`, guias | — |

As naturezas de teste de cada fatia são as das linhas dela na matriz.

**Após revisão e aprovação final da spec e do plano:** P4a e P4e podem começar em paralelo. A estrutura das páginas e os ensaios com dados fictícios independem da autorização dos textos reais. P4f aguarda a integração do PR #36; conferir o roteiro integrado antes de estendê-lo. O #41 já integra a base de P4r e P4h.

**Em paralelo:** (1) P4a → P4r → P4b e P4c → P4d; (2) P4f → P4g → P4h e P4q; (3) P4e. P4n pode começar após P4h. P4i espera a estrutura da P4d, inclusive Contato, e a conclusão de P4e, P4h e P4q. Depois de P4i, P4l e P4j podem avançar juntas.

**Canal aberto só em teste:** da P4i à P4k ainda não existe comando de abertura. Uma fixture em `packages/content/src/testing`, fora do pacote de produção, grava a trava. Ela recusa banco que não seja `portfolio_test_*` nem o do E2E, reconhecido por um comentário que só o harness grava.

**Compatibilidade:** o canal é opcional até a P4h. Da P4i até a abertura explícita do canal na P4p, o contêiner responde `503` no blog, sem link para ele. P4n permite preparar artigos antes da abertura.

**Dependência da P3:** desenvolvimento e ensaios isolados não exigem corte real. Integrar código não autoriza ativação. Entre a release candidata da P3 e o fim da contingência, só entra fatia da P4 com liberação da sessão principal, para não mudar o digest ensaiado. P4o confere a regra de [congelamento e reativação](#o-que-muda-com-o-corte).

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
| Medir só com o conteúdo real | A cobertura dependeria dos textos autorizados em cada idioma |

### Migração e reversão

- URLs e banco só recebem acréscimos. A imagem anterior funciona com o banco novo.
- **Antes do corte:** `git revert` da fatia; a Vercel republica se os deploys estiverem ativos. **Depois:** voltar os slots ao digest anterior; o blog passa a `404`, e o schema continua no backup.
- **Sem deploy:** `CONTACT_FORM_ENABLED=false` e reinício da web, `content-post withdraw` ou `content-channel close`.
- **SemVer:** `minor` por fatia com efeito para quem usa ou opera. As notas da P4f e da P4n pedem repetir `db:provision-roles` e `db:migrate`; a da P4n avisa da senha nova.

## Divergências encontradas

| Fonte | Diz | Tag ou código | Tratamento |
| --- | --- | --- | --- |
| [Guia do Scriptum](../aicontext/integracoes/scriptum.md) | v0.1.0; CMS e agentes planejados | A v0.7.0 entrega ambos, com PostgreSQL | Atualizar na P4g |
| [Guia do Morpheus](../aicontext/integracoes/morpheus.md) | v0.6.0; editor, renderers e prévia planejados | A v0.9.0 entrega os três | Atualizar na P5 |
| [Design system](../aicontext/design-system.md) | Marca cyan-500 | O Morpheus v0.9.0 recusa `#06b6d4`: 2,37:1 contra o mínimo de 3:1. Ele também usa uma só cor de marca nos dois temas | D5 |
| [Guia de storage](../aicontext/integracoes/storage.md) | Chave `blog/example/diagram.webp`; cliente S3 instalado | O Scriptum pede chave por UUID, porque ela aparece em eventos. O SDK saiu na P1; há um cliente próprio em `packages/operations` | RM3; extrair o cliente na P4m; os nomes `R2_*` do guia são mantidos |
| [Spec 002](002-web-astro.md) e spec 004 | Repositório privado | O repositório responde sem login no GitHub | Validar antes de versionar qualquer material público |

## Decisões da P4

**D1. Blog dinâmico.** O proprietário escolheu o blog sem novo build e incluiu as [emendas à P3](#emendas-propostas-à-spec-004) na revisão final. A implementação aguarda a aprovação da spec e do plano. A web só lê publicações pelo canal interno; os logins da API e do backup podem ler rascunhos no banco. A P4 acrescenta um quinto login para edição. Guardar os originais: publicações posteriores ao backup podem se perder e o blog fica fechado até a [conferência](#conferência-depois-de-restaurar).

**D2. Mídia.** Usar `media.alfredopetri.dev.br`. Antes de ativar P4m, concluir o provisionamento autorizado do bucket público separado do backup, credencial exclusiva e DNS; verificar HTTPS, leitura, CORS, cache e isolamento das escritas conforme RM1–6. O upload já torna o arquivo público. Retirar o artigo não o apaga; após a remoção, o cache pode servi-lo por até 24 h.

**D3. Contato.** Ativar o formulário somente após comprovar a [leitura no admin](#6-contato-o-que-é-reaproveitado) e validar o aviso completo por idioma (RC8). Até lá, apenas canais autorizados.

**D4. Publicação.** Antes da tela administrativa, o operador usa os [comandos editoriais](#comandos-do-operador) com Markdown por idioma. Criar rascunho, confirmar publicação de uma revisão e abrir o canal são ações distintas.

**D5. Identidade.** Manter as cores atuais do Hybrid na [direção alpina](../aicontext/design-system.md#direção-alpina-da-p4). A integração do Morpheus fica na P5.

## Insumos para publicação

Pesquisa autorizada pode embasar propostas e traduções em ambiente privado. Preparar primeiro em inglês, com versão `pt-BR` explícita. Não inferir fatos, resultados, vínculos ou autoria. Antes de versionar, enviar mídia pública ou publicar, o proprietário valida o conteúdo e a anonimização e autoriza **cada item e versão em cada idioma**. Experiência exige sua revisão, inclusive nos resumos da Home. Uma autorização não se estende à tradução ou a uma edição posterior.

Manter fontes, rascunhos de pesquisa e evidências privadas fora do Git e dos artefatos públicos. Conferir também campos compartilhados, IDs, slugs, links, imagens, descrições e SEO. Se faltar validação, omitir o item ou a versão, sem inventar substitutos. Essa revisão é editorial; build, testes e execução não consultam as fontes. Exercitar os casos abaixo com dados fictícios.

| Superfície | Mínimo por idioma | Opcionais e ausência |
| --- | --- | --- |
| Abertura da Home | `headline` e `introduction` | Especialidades opcionais. Perfil `null` mantém o título atual |
| Sobre | Perfil com `biography` | Foto, especialidades, credenciais e links profissionais opcionais. Sem biografia, `404` |
| Experiência | Ao menos um item com ID, período, tecnologias, organização, cargo, resumo e resultados | Fim `null` indica atividade atual. Sem item local, `404` |
| Projetos | Ao menos um item com ID, slug, título, descrição, tecnologias, tipo, `featured` e `links` | `featured: false` e `links: {}` são válidos. Sem item local, `404` |
| Contato | Algum canal direto autorizado ou formulário disponível | Nenhum canal específico obrigatório. Sem ambos, `404` |
| Formulário | Dados guardados, finalidade, retenção e canal de eliminação (RC8), além de D3 | Aviso `null` impede o formulário nesse idioma |
| Blog | Artigos publicados para iniciar a divulgação, canal aberto e contingência aposentada | Sem artigos, seguir os [estados da lista](#estados) |
| Foto e imagem social | Se presentes, chave e descrição explícita no idioma | Ambas opcionais. A ausência de uma não impede a outra |

## Referências

[Constituição](../constitution.md) · [Índice de contexto](../aicontext/INDEX.md) · [Spec 002](002-web-astro.md) · [Spec 003](003-api-worker.md) · [Spec 004](004-infraestrutura.md) · [Contato](../aicontext/modulos/contato.md)
