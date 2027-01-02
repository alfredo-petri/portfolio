# 005 — Site público

**Aprovada em 2026-12-28**, com o plano em fatias e as emendas à spec 004 ([registro da revisão final](https://github.com/alfredo-petri/portfolio/pull/39#issuecomment-8172179436)). Etapa P4: Home, Sobre, Experiência, Projetos, Blog, Contato, mídia no R2, SEO e navegação por ID entre idiomas. Base: `main` em `61d4b95e`. A aprovação autoriza implementar as fatias. Não autoriza publicação de conteúdo, deploy, DNS, bucket nem credencial.

**Emenda aprovada para implementação em 2027-01-01:** [identidade visual e controles](#identidade-visual-e-controles), com o [aceite](#roteiro-de-acessibilidade-e-movimento) e a [transição da vitrine](#entregas-visuais-e-transição).

**Ajustes decididos pelo proprietário em 2027-01-01**, depois de ver a vitrine no ar: [o que mudou e o que foi substituído](#ajustes-de-2027-01-01). Valem na vitrine e, no cabeçalho (chip, `switch` e ordem), também nas páginas em Astro, com o mesmo comportamento. As cenas e a composição de Contato chegam ao Astro com a [fatia de cada página](#entregas-visuais-e-transição), salvo a cena da Home, que entrou antes.

**Andamento:** a cena da Home entrou antes da P4d, com a página atual do Astro. As outras continuam com a sua fatia: Sobre e Experiência na P4b, Projetos na P4c e Contato na P4d.

**Bibliotecas lidas nas tags:** [Scriptum v0.7.0](https://github.com/alfredo-petri/scriptum/tree/v0.7.0/docs) e [Morpheus v0.9.0](https://github.com/alfredo-petri/morpheus/tree/v0.9.0/docs). Onde um guia interno discorda da tag, vale a tag ([divergências](#divergências-encontradas)).

O proprietário definiu as [escolhas da P4](#decisões-da-p4). A aprovação final abrangeu a spec, o plano e as [emendas à spec 004](#emendas-propostas-à-spec-004), incluindo o canal local de leitura entre web e API e o quinto login no banco.

**Emenda aprovada para implementação em P4c e P4d.** A [ampliação de Projetos e Contato](#ampliação-para-projetos-e-contato) e a [composição da Home](#conteúdo-de-projetos-contato-e-home) dão sequência à P4b. O Astro habilita só a Home. A [ativação dos textos de SEO](#ativação-dos-textos-de-seo) e as medições v13 chegam com a primeira entrega da P4b; as novas páginas e a prova do corpo descritas abaixo são etapas do plano. Nos pontos visuais, valem os [ajustes de 2027-01-01](#ajustes-de-2027-01-01), posteriores a ela. Continua valendo a [exceção temporária na Vercel](#exceção-temporária-na-vercel).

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
| RG4 | Perfil, experiência, projetos e configuração do site ficam em `apps/web/content/`, fora de `src/`, validados com Zod no build. Arquivo inválido, ID repetido, slug repetido no mesmo idioma, URL fora de `https:`/`mailto:` ou chave desconhecida falham o build com o caminho do campo. Chaves desconhecidas são contadas no caminho do objeto, sem o nome, e a posição delas é omitida se for incerta. Propriedade repetida no mesmo objeto JSON também falha, inclusive com nomes que só ficam iguais depois de decodificar os escapes: a mensagem traz arquivo, linha e coluna da aspa de abertura de cada ocorrência posterior à primeira, sem nome, valor ou ordem no objeto. A mesma chave em objetos distintos é válida. | Node |
| RG5 | Ausência de conteúdo localizado não é erro. Sem os [insumos mínimos](#insumos-para-publicação), conforme a disponibilidade por ID e idioma do [contrato](#ampliação-para-sobre-e-experiência), a página estática desse idioma não é gerada, fica fora da navegação, sitemap e `hreflang`, e responde `404`. A Home segue RG7, o blog segue a tabela de estados e Contato segue RC1. O build lista as ausências sem publicar texto provisório. | Node |
| RG6 | Toda string de interface nova entra nos dois catálogos tipados, inclusive os H1 genéricos das páginas internas. Títulos, descrições, identidade de SEO e o H1 de reserva da Home vêm dos [textos de SEO por origem](#textos-de-seo-por-origem). Apresentação, rótulos específicos, vínculos de resumos e texto de Contato são [conteúdo localizado](#conteúdo-de-projetos-contato-e-home). | Node |
| RG7 | A Home existe nos dois idiomas. Antes da P4d, manter o H1 anterior. A partir da P4d, o único H1 é `profile[locale].headline` com perfil válido e `seo.home.heading` com perfil `null`, sempre da mesma origem e idioma. O segundo continua obrigatório e protegido mesmo inativo. Perfil inválido falha em RG4. Nenhuma escolha muda `home.title` ou `home.description`. | Node, navegador |
| RG8 | A CI não depende de conteúdo pessoal. Uma segunda imagem da web, com conteúdo fictício e o mesmo código, serve aos testes e às medições, e não pode ser publicada ([imagens](#imagem-real-e-imagem-de-teste)). | Node, Docker |

### Home

| ID | Requisito | Teste |
| --- | --- | --- |
| RH1 | Mostrar, nesta ordem e só quando houver conteúdo no idioma: apresentação (`headline` como H1 e `introduction`), especialidades, até 3 projetos em destaque, até 3 resumos de experiência vinculados à Home em ordem de RE1, até 3 últimos artigos e contato. Filtrar antes de limitar cada lista. A apresentação não exige `biography` nem especialidades. Sem perfil, aplicar RG7 e avaliar as demais seções de forma independente. | Node, navegador |
| RH2 | No contêiner, a Home é servida sob demanda para incluir os últimos artigos. Sem artigo no idioma, ou com o canal de conteúdo fora do ar, a seção some e a página responde `200`. | Node, navegador |
| RH3 | Na Vercel, a Home é estática e não tem a seção de artigos. | Node |

### Sobre e Experiência

| ID | Requisito | Teste |
| --- | --- | --- |
| RS1 | Sobre exige perfil com `biography` não vazia. Foto com descrição localizada, especialidades, credenciais e links profissionais autorizados para a página são opcionais. Texto em `prose`, coluna de leitura de 648 px (`40.5rem`), cerca de 75 a 85 caracteres por linha com a Geist. | DOM, navegador |
| RE1 | Experiência lista os itens do mais recente ao mais antigo. Ordem: fim, com atual antes de qualquer data; depois início; desempate pelo ID crescente. Só ano vale como janeiro para comparar com ano e mês. Mostra organização, cargo, período, resumo, resultados e tecnologias. Âncora igual ao ID nos dois idiomas. | DOM, navegador |
| RE2 | O período usa `AAAA` ou `AAAA-MM`; sem fim (`null`), mostra "atual". O fim não pode ser anterior ao início, comparado na precisão comum aos dois, e nenhum pode estar depois do mês do build. `<time datetime>` leva o valor exato do arquivo; "atual" não usa `<time>`. | Node, DOM, navegador |

### Projetos

| ID | Requisito | Teste |
| --- | --- | --- |
| RP1 | Grade de 1, 2 ou 3 colunas com o modelo do [guia](../aicontext/modulos/portfolio.md), mais `id`. Listar todos os projetos do idioma na ordem do arquivo, inclusive os sem destaque. Cada link usa o [rótulo do projeto](#conteúdo-de-projetos-contato-e-home) no idioma, quando houver, ou o genérico do tipo. Links ausentes não deixam espaço nem botão vazio. | DOM, navegador |
| RP2 | Filtro por tecnologia com `?tech=`, aplicado no navegador. Sem JavaScript, todos aparecem e o filtro fica oculto. A contagem é anunciada em região `aria-live="polite"`; o endereço muda sem recarregar e pode ser compartilhado. | DOM, navegador |
| RP3 | Filtro sem resultado mostra o motivo e um botão para limpar. Tecnologia desconhecida em `?tech=` equivale a sem resultado. | DOM, navegador |
| RP4 | Item sem texto no idioma não entra na grade. Se a página existir neste idioma, uma linha informa quantos existem só no outro e leva à lista de lá. Sem nenhum item no idioma, vale a [tabela de estados](#estados). | DOM, navegador |

### Blog

| ID | Requisito | Teste |
| --- | --- | --- |
| RB1 | A lista mostra só publicações do idioma, 10 por página, com título, resumo e data, da mais nova à mais antiga pelo início do período ativo. Atualizar sem retirar preserva data e posição e muda `updatedAt`. Republicar após retirada exige nova revisão aprovada e inicia novo período nesse idioma: a data da republicação determina a nova posição na lista e no feed. | Node, banco, navegador |
| RB2 | Busca `?q=` no título e no resumo das publicações do idioma, sem diferenciar acento ou caixa, com até 100 caracteres; o excedente é ignorado. Funciona sem JavaScript, por formulário `GET`. | Node, banco, navegador |
| RB3 | Filtros `?category=` e `?tag=` por slug, combináveis entre si e com a busca. A categoria filtra só por ela mesma, sem as filhas. Em cache frio a API resolve os termos públicos do idioma. Se algum não existir ou não estiver em uso, mostrar "sem resultado" sem consultar publicações filtradas. | Node, banco, navegador |
| RB4 | `page` fora de 1–100, não numérica ou além do fim responde `404`. | Node, navegador |
| RB5 | O artigo mostra título, resumo, datas de publicação e de atualização, tempo de leitura (200 palavras por minuto, mínimo 1), categorias, tags e sumário quando houver 3 títulos ou mais. | Node, navegador |
| RB6 | Blocos aceitos: parágrafo, títulos 2 a 4, listas, citação, linha, quebra, código e tabela; imagem entra na P4m (RM4). Marcas negrito, itálico, código e link. Nenhum conteúdo executa script. | Node, navegador |
| RB7 | Código tem idioma, rolagem própria alcançável por teclado e realce com contraste de 4,5:1 nos dois temas. Tabela larga rola dentro da própria região nomeada. | Node, navegador |
| RB8 | Após consolidação externa e liberação local, publicação, atualização, correção de nome ou slug de termo público e retirada aparecem em até **10 s** para uma requisição nova e em até **70 s** para quem já tinha a página em cache, sem build, deploy ou reinício. | Node, banco, navegador |
| RB9 | Publicado no idioma pedido: `200`, mesmo com slug igual no outro. Só o mesmo `postId` liga traduções, ainda que os slugs sejam diferentes. | Node, banco, navegador |
| RB9b | Ausência local confirmada: `404`. Se houver publicação com esse slug no outro idioma, oferecer o link com título e `lang`, sem afirmar que é o original ou que falta tradução. | Node, banco, navegador |
| RB10 | Um documento que o renderer não reconhece responde `500` só naquele artigo e gera um evento sem slug nem conteúdo. | Node, navegador |
| RB11 | Há no máximo 300 publicações por idioma; o comando recusa a seguinte. Só lista geral completa ou busca pelo slug confirma ausência. Lista lenta, indisponível ou incompleta não derruba os artigos. | Node, banco |

### Contato

| ID | Requisito | Teste |
| --- | --- | --- |
| RC1 | Na P4d, a página mostra o texto local de Contato e os canais diretos autorizados no idioma, sem formulário. A direção visual segue RA7. A Home termina com a chamada para a página e os canais. Quando o formulário puder aparecer (RC2), acrescentar nome, e-mail e mensagem em Contato. Sem canal e sem formulário, a página não existe. Texto, SEO e links de Sobre não habilitam Contato. | Node, navegador |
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
| RX4 | Feed RSS 2.0 em XML 1.0 por idioma com as 50 publicações elegíveis mais recentes: título, resumo, link, data e identificador estável. Isolar [item legado inválido](#arquivo-do-artigo) com aviso. | Node, banco, Docker, navegador |
| RX5 | JSON-LD: `WebSite` na Home, `Person` em Sobre, `BlogPosting` no artigo. Usar apenas dados públicos validados para essa versão, sem deduzir autoria, vínculos ou resultados. Escapar o JSON para não fechar a tag `<script>`. | Node, navegador |
| RX6 | No blog, busca, filtros e lista vazia têm `noindex` e canonical da lista. Em Projetos, `?tech=` roda no navegador sobre uma página estática: o canonical é o da lista, sem `tech`, e o filtro não acrescenta `noindex`. Artigo com `seo.noindex` no Scriptum (`PostSummary.noindex` na porta) fica fora de sitemap e feed. | Node, Docker, navegador |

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
| RD5 | A API responde ao canal com pool, prazos e limites próprios. Esgotá-lo não afeta contato, autenticação nem prontidão. Descartar conexões perdidas, inclusive no `BEGIN`, e recuperar a capacidade do pool depois de qualquer número de quedas. | Node, banco |
| RD6 | A web alcança qualquer slot pronto da API e continua servindo durante promoção, drenagem e rollback. Socket ausente, conexão recusada ou cortada, `503` e 1 s sem resposta levam ao outro slot, uma vez. A web nova funciona com a API anterior, sem artigos. | Node, Docker |
| RD7 | O operador usa os [comandos](#comandos-do-operador) com login próprio, concessão `owner` ativa e auditoria por ID (D4). As exceções de emergência e restauração usam ator de sistema. | Node, banco, Docker |
| RD8 | A política nega por padrão. O leitor público só tem `publication.read`, em `en` e `pt-BR`. | Node, banco, Docker, navegador |
| RD9 | O canal nasce fechado. O roteiro bloqueia a edição na origem antes da exportação final. Preservar fora da VPS a referência e as restrições por artigo, termo e idioma, com prova independente de atualidade. Banco não conferido nunca vira referência. Após `$DONE`, só o destino verificado pode receber escritas. Retomar `release` não abre o canal: `open` exige refazer retiradas, resolver divergências de taxonomia e aceitar versões antigas uma a uma; perdas são declaradas e auditadas. Sem prova, bloquear só o blog após os controles obrigatórios da P3. | Node, banco, Docker |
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
| Projetos ou Contato com conteúdo em um só idioma (P4c/P4d), na versão publicada | `200` | Dentro | No sitemap, sem par recíproco; RX2 | Home do outro idioma, com aviso |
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
| Contato | Estática, texto e canais diretos, sem formulário | Sob demanda, conforme RC1, RC2 e RC8 |
| Blog, artigo, feed, sitemap de artigos | Não existem (`404`) e não têm link | Sob demanda |
| Imagens de artigos | Não se aplica | R2 público |

O Astro 7.5.2 instalado oferece os dois recursos usados: `injectRoute`, para criar rotas só no modo Node, e o hook `astro:route:setup`, para mudar `prerender` de Home e Contato. Sem adapter, uma rota sob demanda falharia o build; por isso ela nem é registrada na Vercel.

### Como uma publicação aparece

1. A web pede a lista de publicações do idioma e a guarda por até 10 s, contados do início da busca. Requisições simultâneas compartilham a mesma busca. Com 5 s de idade, uma visita já dispara a renovação, sem esperar por ela.
2. No idioma pedido, só a lista geral com `complete: true` e sem o slug prova ausência. Nos demais casos (inclusive lista incompleta ou indisponível), buscar pelo slug: `200` serve o artigo, `404` prova ausência, falha ou falta de capacidade dá `503`. Se a lista demorar 1 s, iniciar a busca direta sem esperá-la. Os equivalentes vêm de `alternates` de `getPublished`, publicações autorizadas do mesmo ID.
3. Só na ausência local, procurar o link de RB9b na lista do outro idioma. Se a lista estiver incompleta e sem o slug, ou indisponível, buscar pelo slug nesse idioma. Sem resultado, tempo ou capacidade, manter `404` sem link. Canal fechado (`409`) sempre dá `503`.
4. Página, busca e paginação são funções puras sobre a lista. Feed e sitemap partem dela.
5. Filtro: em vez da lista geral, pedir uma lista por idioma e combinação exata de slugs à [API](#canal-de-conteúdo). Ela resolve os termos e a interseção numa mesma fotografia. A web aplica busca e paginação ao resultado. Chaves distintas por operação, idioma e, na lista, par ordenado `(category, tag)` com ausência explícita; no artigo, slug. Resultado vazio válido também entra em cache. Não juntar listas de momentos distintos nem usar ausência filtrada para decidir `404` de artigo.

Vencido o prazo, não se usa dado antigo: com a API fora, blog e artigo respondem `503`. A [exceção proposta para a P4](../aicontext/arquitetura.md#concorrência-e-publicação) substitui a invalidação por evento pela expiração local de RN9. Cada processo recompõe feed e sitemap de artigos sob demanda, sem cache compartilhado ou consumidor de `PostPublished`.

### O que muda com o corte

A [validação editorial](#insumos-para-publicação) precede a inclusão no repositório público. Com deploys automáticos ativos, a Vercel publica os merges de `main`. Durante o corte e a observação, o congelamento mantém o alias no deployment observado (versão e SHA), sem seguir os merges. Só a reativação autorizada retoma a publicação automática e aposenta a contingência, após validar a borda local (spec 004, seção 9). O alias congelado não tem blog: `blogInNavigation` só é ligado após essa aposentadoria e a abertura do canal (P4p).

### Exceção temporária na Vercel

O proprietário autorizou publicar já, só na Vercel, uma versão estática provisória de Home, Sobre, Experiência, Projetos e Contato, com o conteúdo aprovado nos dois idiomas. Ela sai antes do aceite e das medições das páginas definitivas, que continuam obrigatórios para as páginas em Astro.

- **Como sai:** o comando de build da Vercel roda `showcase/build.mjs` depois do Astro e substitui apenas os dez HTML e `sitemap-0.xml`, salvo as [rotas em Astro das versões de PR](#rotas-em-astro-nas-versões-de-pr), acrescentando a folha de estilo e as fontes da marca. Mantém 404, demais arquivos, `robots.txt`, redirecionamentos e os [caminhos registrados](#rotas-e-urls), sem blog. Prévia não é indexada.
- **O que não muda:** build do Astro, `apps/web/content/`, imagens Docker, CI e suas medições. Nenhuma evidência destas páginas vale como aceite das definitivas.
- **Interface:** textos próprios nos dois idiomas, fora dos catálogos do Astro. O tema segue o sistema, inclusive sem JavaScript; até a [entrega visual](#entregas-visuais-e-transição), um `<select>` nativo opcional guarda outra escolha no navegador, na chave `theme`. Projetos não tem filtro nesta versão, e nenhuma das dez páginas tem RUM.
- **Alcance:** enquanto durar, RG4, RG6, RG7, RP2, RP3, RN5, RN6 e a composição das páginas não se aplicam a esses dez HTML. As demais regras continuam valendo, inclusive privacidade e [autorização editorial por item e idioma](#insumos-para-publicação).
- **Teste:** `scripts/showcase.test.mts`, só com dados fictícios.
- **Fim:** no [segundo PR da P4d](#dois-prs-da-p4d), após aprovação e provas das cinco superfícies nos dois idiomas, [substituir os dez HTML juntos](#transição-da-vercel-na-p4d) e retirar na mesma entrega a sobreposição, seu comando, `showcase/` e esta exceção.

#### Rotas em Astro nas versões de PR

Para ver cada página antes da troca, o mesmo script tem uma lista explícita de rotas que conservam o HTML do Astro. Ela começa vazia e cresce com a fatia que entrega cada página, com um caminho por idioma.

- **Onde vale:** só com `VERCEL_ENV=preview`. Em produção, com valor ausente ou com qualquer outro, a vitrine cobre as dez rotas. A Vercel usa `preview` em todo deployment que não é de produção, também no de uma branch sem PR.
- **O que não muda:** `sitemap-0.xml`, folha de estilo, fontes e as rotas fora da lista. Prévia continua sem indexação.
- **Recusa:** rota fora das dez, repetida ou sem HTML do Astro para o build antes de gravar qualquer arquivo. Vale em todo ambiente, para um erro na lista aparecer antes do merge.
- **Limite:** ver a página ali não vale como aceite. As provas continuam nas imagens da CI.

### Imagem real e imagem de teste

O conteúdo de `content/` é compilado, e a imagem de release só inclui material autorizado. Por isso a CI constrói a web duas vezes, do mesmo commit:

| | Imagem real | Imagem de teste |
| --- | --- | --- |
| Conteúdo estático | `content/` | `apps/web/test/content/`: fixo, inventado, nos dois idiomas, com 12 projetos |
| [Textos de SEO](#textos-de-seo-por-origem) (P4b) | `apps/web/seo/` | `apps/web/test/seo/`: inventados, com o mesmo contrato |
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
| Perfil (inclusive o H1 com perfil na P4d), experiências e vínculos, projetos e rótulos, texto e canais de Contato | `apps/web/content/*.json` | Sem tabela na P4. A P5 decide se vão para o banco, junto da tela que os edita |
| H1 anterior da Home, títulos, descrições e identidade de SEO das páginas estáticas | `apps/web/seo/{en,pt-BR}.json` desde a P4b | Só do build, por origem e idioma. Ver [contrato](#textos-de-seo-por-origem) e RG7 |
| Dimensão da imagem | Chave do objeto | O Scriptum guarda a dimensão, mas não a devolve na leitura pública |
| Prova editorial vigente | Equipamento do operador e [inventário independente](#cópia-pelo-operador) | O host guarda estado de trabalho; nem ele nem o backup do banco decidem a versão vigente |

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
| `portfolio_api` | `SELECT` em `publications`, `revisions`, `revision_terms`, `revision_media`, `terms`, `term_localizations`, `policy_versions` e `migrations`; `INSERT (organization_id, version)` e `UPDATE (version)` em `policy_versions`; `SELECT (organization_id, state, system_identifier, database_oid, publication_pending)` em `app.content_release` |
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
| Continuidade editorial | A prova cumulativa acompanha cada operação protegida, não o calendário do dump. Não acrescentar objetos, prefixos, tokens ou exceções à retenção no R2; o pacote não substitui backup, `config/`, eliminações nem os originais dos artigos |
| Eliminações e sanitização | Não mudam. Nenhuma transação do Scriptum toma a trava `7303004`, e a leitura pública não depende de concessão |

### Conferência depois de restaurar

**O problema:** backup às 3h, artigo retirado às 10h, restauração às 15h. No banco restaurado, o artigo volta a constar como publicado. Com uma correção posterior ao backup, volta o texto antigo.

**Trava:** `app.content_release` tem chave primária na organização, estado, versão, identificador do cluster, OID do banco, instante do backup, ator e data. Guarda também bloqueio da origem por ID de restauração, geração editorial, referência esperada ou motivo da pendência, operação reservada, recibo e `publication_pending`. Cada gravação incrementa a versão. Só `open` com os dois identificadores atuais e `publication_pending = false` permite leitura. Sem linha, com `closed`, `restored`, pendência ou identificação divergente, responder `409`; erro de leitura dá `503`. Desde P4g, nos dois slots e em rollback, conferir a trava na [mesma fotografia do resultado](#canal-de-conteúdo), inclusive no detalhe por slug.

#### Cópia pelo operador

**Fronteira.** O operador inicia no seu equipamento o cliente de linha de comando da release. Ele confere o destino e usa o acesso SSH administrativo existente, com chave do host verificada, para chamar um controlador de execução única na VPS. O controlador valida ambiente, organização, versão e comando e executa o job `content` da imagem aprovada. Trocar plano, prova e confirmações em fluxo privado da sessão, sem terminal, encaminhamento de agente ou serviço novo. Não passar material privado em argumentos, logs, histórico, telemetria, Git ou artefatos da CI. SSH não substitui a concessão `owner` nem a confirmação de D4.

**Dois registros distintos:**

1. No equipamento do operador, um pacote privado, versionado, cifrado em repouso e autossuficiente por ambiente e organização. Incluir identidade da instalação e dos bancos, geração, sequência, antecessor, referência completa com termos, fotografias necessárias, vetos, divergências, lacunas, planos, intenções, recibos e sucessão de ciclos, inclusive abandonos e transferências pendentes. Uma lista de hashes sem os dados não recupera a referência.
2. Fora da VPS e do domínio de restauração do pacote, manter o inventário autoritativo do proprietário. Exigir um registro de acréscimo irreversível com leitura direta da ponta atual, identidade da fonte conferida no provisionamento e avanço exclusivo condicionado à ponta anterior. Registrar instalação, ambiente, organização, sequência estritamente crescente, fase, operação, antecessor, tamanho e hash do pacote exato. O cliente só pode consultar e acrescentar; não apagar, substituir ou reinicializar. Não guardar textos nesse inventário.

Conferir a fonte original sob custódia do proprietário a cada operação e retomada. Nunca reconstruir a autoridade do próprio pacote. Uma cópia do inventário, mesmo íntegra e compatível com um pacote antigo, não prova atualidade. Arquivo ao lado do pacote, relógio, assinatura isolada, maior versão encontrada ou inventário restaurável junto com o equipamento não bastam. Se a autoridade estiver inacessível ou puder ter regredido sem detecção, não criar nova linha de confiança nem abrir, mesmo com `--origin-lost`. Antes da ativação, demonstrar com o meio escolhido que a regressão conjunta é detectada. Não pressupor essa propriedade do sistema de arquivos.

**Gravação confirmada.** Para cada avanço, salvar o novo pacote sem sobrescrever o anterior (área privada, temporário exclusivo, `fsync`, publicação atômica e `fsync` do diretório). Reabrir, decifrar e validar conteúdo, identidade e bytes. Acrescentar a entrada ao inventário de modo durável, reler a ponta diretamente e conferir outra vez o pacote indicado. Só então confirmar ao controlador na sessão autenticada, vinculando desafio de uso único, operação, fase, banco, geração, sequência e hash do plano. Não aceitar confirmação gravada em arquivo para outra sessão. Uma queda antes do avanço deixa só um candidato; depois dele, reler a ponta, nunca voltar um número ou duplicar a operação. Falha ou resposta perdida exige reconciliação, não repetição do efeito.

O controlador guarda fora de `$WORK` e dos volumes restaurados apenas o estado local necessário à execução e à recuperação, com os mesmos cuidados de gravação. Confere permissões e bytes e entrega ao job só a entrada do plano. O pacote integral, o inventário e suas credenciais não são montados. O selo da P3x cobre apenas o que o roteiro efetivamente sela em `$WORK/state`. Nenhum segredo SSH, de custódia ou de restauração chega ao editorial.

#### Referência entre ciclos

Separar **fotografia** (o que está publicado no banco) de **referência** (o que pode voltar ao ar). A exportação final da origem conferida, aberta ou fechada, precisa concordar com a projeção consolidada fora da VPS. Divergência não autoriza substituir a referência. Se a origem aguarda conferência, exportar a fotografia para diagnóstico e transmitir a referência anterior, restrições e lacunas sem substituí-las. Repetir em cada sucessor, mesmo com backup de outra geração. Nunca usar o dump, a fotografia pendente, `close` ou `$DONE` para atestar uma abertura.

**Projeção protegida.** Na v0.7.0, [`localizeTerm`](https://github.com/alfredo-petri/scriptum/blob/5ec84a539b52f32fd2a9fe02c033b7c06e6f4247/src/core/service.ts#L2196-L2214) altera a localização compartilhada. [`taxonomyOf`](https://github.com/alfredo-petri/scriptum/blob/5ec84a539b52f32fd2a9fe02c033b7c06e6f4247/src/core/service.ts#L1010-L1018) a resolve a cada leitura, omitindo as ausentes. Exigir nova revisão não congelaria esses valores. Na fotografia, referência, planos e provas, comparar na mesma organização:

- Por `(postId, idioma)`, revisão, slug, início do período ativo e atualização com a precisão da origem, além das associações de `revision_terms` por tipo, ID e ordem, inclusive sem localização. Reconstruir equivalentes pelo conjunto autorizado do mesmo artigo e a ordem das listas pelas datas e ID. Não confundir republicação com atualização nem mudar datas por editar um termo.
- Por `(tipo, termId, idioma)`, presença e par exato `(nome, slug)` ou ausência explícita. Conferir também a relação inversa `(tipo, idioma, slug)` → ID e o conjunto de publicações alcançadas pelo filtro. Considerar os dois lados de cada mudança, inclusive ocupante do slug no destino, mesmo sem uso público. Nunca casar termos pelo texto ou inferir igualdade só pelo ID.
- Texto, documento, tipo, SEO e referências de mídia vêm da revisão; objetos e marcas seguem RM6. Créditos, árvore e descrição de termo não integram a projeção da P4. Não enviar a referência privada à web.

**Restrições de termo.** Conservar a localização autorizada e os vetos aos valores antigos retirados na correção de nome ou slug no tipo e idioma afetados, inclusive contra reaparição por outro ID. Não vetar o campo que permaneceu igual. Distinguir valor vetado de slug autorizado para outro ocupante: neste último caso, só vale o vínculo explícito da referência, nunca o do backup. Aplicar a todos os artigos afetados, sem mudar o outro idioma. Manter as restrições mesmo sem publicação atual do termo, após retirada, nova geração ou troca de revisão. `term`, `publish` (inclusive republicação) e `open` conferem o resultado público inteiro contra elas. Nem `--accept` nem declaração de perda as anulam.

Herdar cada restrição com sua origem e sequência. Só uma mudança confirmada na linha de sucessão substitui a expectativa correspondente; conservar os vetos ainda aplicáveis e as demais referências independentes. Não escolher pelo relógio, por ID igual ou pelo último arquivo. Se provas incompatíveis não tiverem sucessão comprovada, manter a pendência editorial até reconciliá-las.

**Transição sob concorrência.** Serializar por organização `open`, `publish`, `withdraw` e `term` protegido com a captura final. O cliente toma a trava no equipamento e o controlador a do host. A cada avanço, conferir condicionalmente o antecessor no inventário. Uma operação pendente só admite reconciliação, nunca outro escritor. A manutenção barra admissões antes de drenar. Não esperar SSH sob transação, trava de linha ou trava de revogação. Limitar a espera da sessão; desconexão ou prazo vencido invalida o despacho pendente. `close`, revogação e manutenção de emergência independem do equipamento.

1. **Reservar.** Após simulação, confirmação e autorização, conferir a ponta externa e o antecessor no banco ativo. Em transação curta, reservar a operação única e marcar `publication_pending` antes de admitir a alteração. Isso só suspende novas leituras no canal; não muda conteúdo nem abre o canal. Vincular a versão resultante à reserva, sem tolerar qualquer outra mudança. Aplicam-se os prazos dos caches já emitidos de RB8. Uma operação só está concluída para RB8 após a consolidação e a liberação local.
2. **Antes do efeito**, obter a [gravação confirmada](#cópia-pelo-operador) da intenção e da projeção proposta. `withdraw` impõe veto no idioma. Correção por `publish` ou `term` impede a volta do estado anterior, mesmo com o canal fechado. Republicação não remove veto; `open` só propõe uma geração. Sem confirmação atual, nenhum efeito editorial.
3. **Executar uma vez.** Na transação da alteração, após revalidar a concessão (RD11), travar `content_release` com `FOR UPDATE` até o commit e revalidar plano, reserva, versão, antecessor e barreira. Gravar efeito, auditoria e recibo juntos (operação, geração, sequência da intenção, hash do plano e projeção efetiva). Manter `publication_pending` até a confirmação externa do resultado. `close` e a barreira preservam reserva e recibo. Não sobrescrever resultado pendente.
4. **Consolidar antes do sucesso ou da operação seguinte.** Confrontar intenção e recibo no banco ativo comprovado, nunca no dump. Com commit comprovado, salvar e reler externamente o pacote com recibo e resultado, avançando uma só vez. Só `open` confirmado fixa a projeção da nova geração. Só publicação confirmada em geração conferida pode substituir o veto de retirada daquele artigo e idioma. Não remover vetos de termo. Após confirmação, limpar a reserva e a suspensão por atualização condicional no mesmo banco, sem abrir canal fechado. Revalidar RD11 para liberar leitura; com `close`, revogação ou manutenção superveniente, concluir a reconciliação com o canal fechado, preservando `restored` se aplicável. Nunca reabrir por confirmação atrasada.
5. **Retomar.** Provar saída do job e fim da transação antes de decidir. Se o resultado já está na ponta, conferir e concluir só o passo local faltante. Com aborto comprovado, registrar o desfecho externo, desfazer apenas a reserva e a restrição da tentativa, respeitando qualquer fechamento. Com resultado incerto ou banco perdido, preservar todos os vetos e a lacuna, sem promover geração, publicação ou republicação. Exigir retirada se o item vetado reaparecer. Para correção incerta, não expor nem aceitar a versão anterior: exigir reparo protegido comprovado ou retirada antes de abrir. Encerrar a tentativa incerta só após impedir seu despacho tardio e consolidar externamente a dúvida como restrição, nunca como confirmação.

Para `term`, vincular à intenção os estados anterior e pretendido, as colisões, os idiomas e todos os artigos atingidos. Revalidar e gravar todas as localizações, eventos, auditoria e recibo na mesma transação; falha em um idioma desfaz o lote. Só o commit comprovado e consolidado em geração conferida atualiza a referência de todos os afetados. Em conferência, registrar o reparo sem promover o observado nem substituir o esperado. Para IDs ou datas gerados pelo banco, vincular no plano a criação prevista e no recibo o resultado exato, sem copiar textos para a auditoria.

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
| 7. Migrar e aplicar | Na transação que revoga concessões, `merge` impõe `restored`, instante do backup, ciclo e pendência determinada fora do dump. Descartar bloqueio, reserva, suspensão e recibo do dump, nunca os vetos externos. Vale sem linha, sem schema no backup ou no mesmo banco esvaziado | P4p |
| 8. Conferir e liberar | `verify` exige esses valores antes de `release`. `$DONE` efetiva a troca de banco, não a abertura. Com o stack no ar e o canal fechado, reconciliar a sucessão, fazer `review`, reparos de termos, retiradas e `open` | P4p |

**Sucessão fora da VPS.** Aplicar a [gravação confirmada](#cópia-pelo-operador) também às transições da recuperação. O roteiro de desastre não espera pelo equipamento do operador:

- Com a origem protegida, reconciliar a última operação se possível e guardar externamente a captura final com suas restrições. Antes de efetivar a troca, registrar a intenção de sucessão com antecessor, `$ID`, prova de `verify`, identidade do destino, vetos e lacunas. Antecipar também a intenção de abandono ou transferência de bloqueio, preservando o ID efetivo até confirmar a transição. Consolidar o resultado comprovado antes da próxima alteração protegida. Abandono confirmado invalida o plano da troca, nunca a referência ou os vetos da origem.
- Se perder comunicação perto de `$DONE`, conservar a intenção prévia e os vetos. Com prova local válida, reconciliar pela fronteira da troca abaixo: antes de `$DONE`, retomar ou comprovar abandono; com `$DONE` comprovado, usar só o plano persistido, o marcador e `$NEW` verificado. Repetir a confirmação externa sem duplicar a sucessão. Ausência de resposta não prova ausência de `$DONE`.
- **Sem equipamento ou confirmação**, admitir somente recuperação com bloqueio editorial. Não avançar a autoridade por conta própria. Reter localmente as provas disponíveis, marcar a pendência em `merge` e verificá-la em `verify`; se a falha for posterior, manter `restored` e registrar a falta de consolidação. No abandono, manter a origem fechada e a devolução pendente de conferência externa. Não dispensar manutenção, isolamento, exportação editorial com origem acessível nem **exportação final obrigatória de eliminações da 004**. Cumpridos os controles da P3, liberar os demais serviços. Ao reconectar, exigir a ponta vigente e reconciliar as transições locais antes de autorizar edição ou abertura.
- **Host destruído:** em host limpo, executar a recuperação da 004 com identidades novas, sem consultar o host antigo ou usar seu volume. Pelo cliente do operador, conferir a autoridade e importar a referência e as restrições comprovadas em área privada do controlador, nunca a permissão de servir. Vincular o novo ciclo ao último registro externo vigente. Se o resultado anterior não puder ser provado, transportar a intenção, a união conservadora das restrições possíveis e a lacuna. Não inferir aborto, aceite, transferência ou `$DONE` da perda do host. Se faltar prova necessária para delimitar o que pode voltar, manter o blog bloqueado. Não retomar como se fosse o roteiro perdido.

**Barreira de edição (passo 2):**

1. Desde a P4n, `term`, `draft`, `publish`, `withdraw` e, quando entrarem, `upload`, `remove` e `open` tomam a mesma trava consultiva exclusiva por organização antes de ler o bloqueio. Só entram se ele estiver vazio. Todas as escritas usam a sessão que detém a trava, mantida até o último efeito, inclusive no bucket. Detectada a perda da sessão, interromper o comando, sem reconectar para gravar. Na P4m, antes de concluir a drenagem, impedir novas partidas dos jobs de mídia e provar que os anteriores terminaram, inclusive se perderam a sessão. Despachos em trânsito seguem RM6.
2. O roteiro confere `before_switch` e o banco da origem. Em transação curta, `export` cria ou atualiza a linha com o bloqueio de `$ID` e fecha o canal como `close`, sem esperar a trava consultiva. Recusa bloqueio de outro ID. A partir do commit, novas edições são recusadas (`conflict`). **Depois** toma a trava, sem segurar linha, espera terminar a edição já admitida e relê o bloqueio. Só com o mesmo ID exporta todas as publicações, inclusive além de 300, numa única fotografia do banco. `close` e revogação continuam disponíveis e não apagam o bloqueio.
3. Antes de `close_origin`, exigir com origem acessível a fotografia completa e o registro durável de sua prova (`$ID`, organização, banco, quantidade e hash) no host e no estado do roteiro em `$WORK/state`. Falha desta exportação impede isolamento e `merge`; não é perda total. Distinguir uma prova **herdada** indisponível: registrar a pendência bloqueante sem promover a fotografia. Vincular fotografia, referência efetiva, restrições e lacunas ao ciclo no plano confirmado de `merge` e em `verify`. `review` e `open` recusam lista trocada, truncada ou sem vínculo de sucessão.
4. O bloqueio sobrevive à saída do job, queda e reinício. Retomar com o mesmo `$ID`, sem desbloquear por prazo. Usar a trava de manutenção do host para revalidar `.current` e serializar reserva, exportações, isolamento, troca e abandono entre ciclos. Ela não substitui o bloqueio no banco.

**Retirada concorrente (CA-28/45).** A trava consultiva controla a drenagem; quem decide a ordem é a trava da linha de `content_release`. Serializar a captura final com a edição não impede a transação curta da barreira enquanto um comando termina. A captura espera a saída dele:

- `withdraw` já travou a linha e revalidou a reserva. A barreira espera. Confirmada a retirada com recibo, a captura não contém o artigo e conserva o veto, inclusive se a sessão cair antes da consolidação.
- A barreira confirma primeiro e muda a versão. Mesmo admitido e com intenção registrada, `withdraw` falha na revalidação e aborta. A captura ainda contém o artigo. Com aborto comprovado, reconciliar e desfazer só o veto dessa tentativa, sem registrar retirada.

Nas duas ordens, conferir o desfecho antes de usar a captura como referência. Na dúvida, manter o veto e a pendência separados da fotografia observada. Não admitir outro escritor nem dispensar as exportações obrigatórias.

**Abandono antes da troca com origem disponível (`back_to_origin`):**

1. Sob essa trava, conferir ciclo, origem e ausência de `$DONE`. Remover o destino (`drop_restored`) e desfazer o isolamento (`unseal_origin`). Antes de `leave_host`, invalidar as exportações para a troca abandonada, não a referência nem os vetos da origem. Registrar em disco, fora de `$WORK`, a devolução pendente com ID do ciclo, identidade da origem e quem reassume o host. Não esperar `open_stack "$OLD"` para devolver o host.
2. Após `leave_host`, inclusive na retomada, não repetir `take_host`. Sob a trava, conferir a devolução pendente, `.current` e a ausência de sucessor antes de `open_stack "$OLD"`. Confirmar a mesma origem ativa e saudável, retirar apenas o bloqueio efetivo comprovado por atualização condicional e encerrar a pendência. Repetir após queda aceita uma limpeza já concluída. O canal continua fechado.
3. Se a origem não subir, a pendência não impede outro ciclo. Na reserva, o sucessor assume em disco a pendência da mesma origem e invalida o roteiro anterior. Antes da transferência, persistir o ID efetivo e o pretendido. Sob manutenção, trocar um pelo outro em atualização condicional, sem intervalo livre, antes de `export`. Só depois do commit consolidar o novo ID em disco.
4. Na retomada ou em novo abandono, preservar a prova mesmo sem acesso ao banco. Antes de transferir ou limpar, reler a linha sob trava e reconciliar com a última transição comprovada. Em A → B → C, se B desistir antes do commit da transferência, C herda A; se desistir depois, herda B, mesmo com a confirmação em disco interrompida. Nunca inferir o bloqueio pelo último ciclo. Se já houve limpeza comprovada, aplicar a barreira normal. Origem divergente, ID alheio ou dúvida interrompem a operação. Em perda total, vale a exceção da 004, sem desbloquear a origem.

**Fronteira da troca (passo 8 e “A origem sumiu no meio” da P3x):** sob a trava de manutenção, conferir `.current`, reserva do ciclo e posse de `$NEW` nas duas topologias. Se não for possível determinar o estado de `$DONE`, parar.

- **Antes de `$DONE`:** persistir a prova de `verify` vinculada ao ciclo, volume e banco de destino. Enquanto `$OLD` é ativo, manter `before_switch` e `origin_closed`. Em `release`, inclusive na retomada, `stack_uses "$NEW"` já é obrigatório: repetir `claimed`, `new_volume_free` e as provas de manutenção e isolamento sem chamar `before_switch`, que exigiria a configuração antiga. Com `LOST=no`, comprovar identidade, selo, ausência de contêineres ligados ao volume e inacessibilidade para PostgreSQL, mesmo com banco ilegível. Se o volume sumir, parar até comprovar e declarar a perda conforme a P3x. Falha do R2 não é perda total.
- **Com `LOST=yes` antes de `$DONE`:** a reserva indica ausência do volume. Repetir a prova de ausência (`origin_gone`) a cada retomada e imediatamente antes da troca ou do abandono sem retorno à origem. Se `$OLD` reaparecer ou houver dúvida, bloquear troca e abandono, manter a manutenção e levar o caso ao proprietário. Não desfazer a declaração de perda, ligar ou remover `$OLD`. Preservar as exportações finais válidas; a declaração não substitui o aceite auditado de eventual intervalo sem cobertura (004, seção 8.1).
- **Depois de `$DONE`:** a troca é irreversível, mesmo se a subida falhar. Recusar abandono e declaração de perda. Retomar `release` sem regravar `$DONE`, repetir a restauração ou abrir o canal. Conferir a reserva (`reserved_here`) sem consultar, montar ou ligar `$OLD`, que pode sumir ou voltar. Revalidar a manutenção e subir ou reconciliar somente `$NEW`. Para a sucessão editorial, apresentar ao operador apenas o plano persistido, `$DONE` e o destino verificado, ou manter a pendência. Antes de autorizar escritas, conferir volume e banco contra a prova de `verify` e demonstrar pela configuração e pelos serviços reais que só esse destino pode recebê-las, inclusive após reboot. Manter a manutenção até confirmar a saúde e os slots esperados.

O registro e o descarte da origem seguem separados da subida (004, T41). Manter `$OLD` fora de rotas, jobs e backups. Preservar as provas do ciclo, da perda ou do reaparecimento. Se a origem sumir antes do registro, guardar a evidência da ausência. Se já registrada, manter a pendência e os alertas até comprovar o descarte autorizado. Ausência não prova descarte.

`review` e `open` reaplicam primeiro todos os vetos. Retirada pendente exige retirar. Divergência de taxonomia, mesmo em revisão anterior, exige recompor a projeção autorizada ou retirar **todos** os artigos ainda afetados naquele idioma. Só então comparar as publicações restantes com a referência confiável:

| Caso | O que o operador faz |
| --- | --- |
| Publicado aqui, ausente da referência | Retira de novo. `open` recusa enquanto restar algum |
| Slug diferente, ou mesma revisão com datas diferentes | Retira e só republica depois da conferência. Não ajustar datas nem aceitar outro período por igualdade de revisão |
| Revisão diferente, mesmo slug e taxonomia conferida | Retira, ou aceita a versão antiga e suas datas com `--accept <artigo>:<idioma>` em `open`. Sem uma das duas, `open` recusa |
| Só na referência | Não recriar automaticamente. Para voltar ao ar, preparar rascunho a partir do original e publicar só depois da conferência |

O aceite não tem estado intermediário: vale só para aquele `open`, entra no código de confirmação e gera uma entrada de auditoria por artigo, com as duas revisões e datas. Não autoriza mudar associações, ordem ou localização.

**Reparo com canal fechado.** Usar `term` por ID e idioma para repor exatamente o par esperado. Se outro termo ocupar o slug, deslocar primeiro o ocupante para seu par autorizado. Em troca circular, usar um slug temporário livre e nome seguro, previstos no plano; mover o segundo e finalmente repor o primeiro. Cada passo protegido admite estado intermediário apenas com canal fechado, sem transformar a posição temporária em referência nem vetar o valor final autorizado. Retomar pela última operação reconciliada e repetir `review`.

Se o ocupante não tiver destino comprovado, retirar seus artigos afetados antes de liberar o slug com par neutro sem uso público. Sem ID recuperável, com associações divergentes, expectativa vetada por correção incerta ou quando seria preciso apagar uma localização (a v0.7.0 só faz upsert), retirar os afetados. Após `open`, corrigir de modo protegido e preparar revisão segura. Não forjar IDs, apagar linhas nem remapear artigos automaticamente.

**Perda e indisponibilidade.** Perda real do banco (004, 8.1) não é sinônimo de `LOST=yes`, que trata do volume.

- Perda após prova final válida: manter a comparação normal. Uma referência herdada íntegra com todas as restrições intermediárias comprovadas continua válida se a origem pendente se perder. A perda não converte a fotografia em referência nem dispensa conferência.
- Perda real antes da prova final: conservar a referência externa aplicável, os vetos e as divergências; exigir também declaração para o intervalo descoberto. Só admitir perda sem lista se a autoridade atual e o pacote íntegro comprovarem que a perda impediu produzir a referência e não houver referência herdada exigível. Lista vazia comprovada é uma lista. Propagar a lacuna nos ciclos seguintes, inclusive com origem novamente legível.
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

**Fragmentos de projetos:** preservar sem alteração todos os fragmentos já divulgados e seus destinos. Em Projetos e na Home, o `id` do `article` é o próprio `id` do projeto, nunca o `slug` localizado. Para IDs novos que coincidam com `main`, `language-warning`, `project-technology`, `home-specialties`, `home-projects`, `home-experiences` ou `home-contact`, usar `project--<id>` nas duas superfícies e nos dois idiomas, mesmo quando o elemento interno não aparece. Essa regra não autoriza mudar links preexistentes. Assim, `#main` continua reservado ao salto e `#project--main` leva ao cartão. Cada fragmento tem destino único. Usar `--` nos IDs internos derivados para mantê-los fora da gramática kebab-case dos projetos, sem restringir o schema nem mudar as âncoras de Experiência.

```ts
type RouteId = "home" | "about" | "experience" | "projects" | "blog" | "contact"
localizePath(id: RouteId, locale: Locale): string
localizePostPath(slug: string, locale: Locale): string
type Equivalents = Partial<Record<Locale, string>> // só caminhos publicados
alternates(equivalents: Equivalents, site: URL): ReadonlyArray<Alternate>
```

P4a migra `SeoHead` e os testes de `alternates(id, site)` para a nova assinatura. Cabeçalho, alternador, SEO e sitemaps usam a mesma disponibilidade por ID e idioma. Registrar um caminho não publica a página. O destino de saída de RG3 não cria um equivalente. Manter o primeiro foco no link para o conteúdo e posicionar o alternador antes dos links variáveis na ordem natural, sem `tabindex` positivo ou links fictícios.

### Identidade visual e controles

**Percurso (RA7, D5).** Manter a marca, a paleta e os tokens do Hybrid. A mesma cordilheira tem céu transparente, sem astros nem halos. A luz refletida na neve e no gelo sugere a posição do sol ou da lua. Concentrar os pinheiros nos vales, com poucos nas alturas. As cenas não têm marcos nem trilha desenhada: o percurso vem da paisagem e da luz. Essa regra não se aplica à linha do tempo de Experiência.

| Página | Cena | Claro | Escuro |
| --- | --- | --- | --- |
| Home | Junto à apresentação, o lago congelado reflete o primeiro cume (RG7, RH1) | Amanhecer | Nascer da lua |
| Sobre | Vale aberto com um rio, na abertura, antes da coluna de leitura | Manhã | Lua em ascensão |
| Experiência | Primeiro cume conquistado | Sol alto | Lua alta |
| Projetos | Passagem de altitude | Fim de tarde | Lua descendente |
| Contato | Outra margem, sem sugerir envio; de borda a borda, fecha a página sobre o rodapé | Entardecer | Ocaso lunar |

Só a página e o tema efetivo determinam a fase, sem relógio, progresso salvo, JS de arte ou vínculo com a rolagem. As cenas são estáticas. Preservar o espaço e a ordem do conteúdo. A decoração fica fora da árvore de acessibilidade e não disputa IDs com controles, âncoras ou outras figuras.

**Cabeçalho.** O menu fica à esquerda; o chip de idioma e o `switch`, nesta ordem, ficam à direita em todas as larguras. Quando não cabem na mesma linha, os controles ocupam a primeira e o menu, a seguinte. O nome do site não se repete ali como link: o menu já leva à Home, e o nome continua no rodapé e nos metadados.

No HTML, os controles vêm antes do menu. É a única ordem que mantém RG3 com menus de tamanhos diferentes. Em duas linhas, ela é a própria ordem visual. Em uma linha, o foco passa pelos controles, à direita, e depois percorre o menu da esquerda para a direita. São dois grupos independentes, e a ordem dentro de cada um é a visual (WCAG 2.4.3). Não usar `tabindex` para mudar isso.

**Contato.** O `h1`, com o nome da página, é um rótulo pequeno acima da pergunta, que é o `h2` e a maior voz da página. Depois vêm o texto e os canais, e a cena encerra a página. Cada canal é um bloco inteiro clicável, com nome e endereço visíveis e seta só quando leva a outro site. LinkedIn vem primeiro, maior e preenchido; sem ele, o destaque é do primeiro canal da lista. A ordem dos demais é a do conteúdo. Ordem e preenchimento indicam o peso, não só a cor. Funciona com 1, 2 ou 3 canais.

**Idioma (RG3).** No chip `EN | PT-BR`, a ordem é fixa. O idioma atual é texto distinguível sem cor. Só o outro é link HTML, com `lang` e `hreflang` do destino e nome acessível com o código visível e o nome completo do idioma. É o segundo foco nativo, logo depois do salto para `main`. O trilho do chip tem a altura do trilho do `switch`, cerca de 28 px; a área de toque do link tem ao menos 44 × 44 px e não invade os alvos vizinhos. Sem equivalente, nomear também a saída de RG3 no texto visível do link e associar o aviso de falta de tradução só quando couber.

**Tema.** Substituir o `<select>` da vitrine e o menu Radix do Astro pelo mesmo `switch`, único controle de tema. Da [002, R6](002-web-astro.md#tema), muda só o menu. Manter a ilha `ThemeToggle` no Astro.

- O `switch` tem nome localizado estável e dois estados: ligado no escuro e desligado no claro, seja o tema escolhido ou do sistema.
- Sem escolha salva, a página está em modo automático: segue o sistema e acompanha as mudanças de `matchMedia`.
- Um acionamento inverte o tema efetivo. Se o novo tema difere do sistema, salva a escolha. Se coincide, remove a escolha salva e volta ao modo automático.
- Uma escolha salva não muda quando o sistema muda, mesmo que os dois passem a coincidir. Só um acionamento a remove.

A escolha fica em `localStorage.theme` e vale entre páginas, idiomas e recargas. Os valores já gravados continuam válidos: `light` e `dark` são escolhas; `system` equivale a não ter escolha. Iniciar em modo automático se faltar a chave, o valor for inválido ou a leitura estiver bloqueada. O armazenamento bloqueado nunca impede a troca: se gravar ou remover falhar, aplicar o novo tema na página sem erro. Ao restaurar a página do cache de navegação (`pageshow` com `persisted`), ler a escolha de novo. Se a leitura falhar, ou se a última gravação falhou, manter o tema que a página já mostrava. O primeiro script do `head`, síncrono e anterior aos estilos, aplica o tema e `color-scheme` já na primeira pintura. Na troca, suspender transições até o próximo quadro e respeitar movimento reduzido. Sem JS, seguir o sistema, manter idioma e arte funcionais e não exibir o controle de tema inerte.

#### Ajustes de 2027-01-01

Decisões do proprietário sobre a emenda visual da mesma data, já incorporadas ao texto acima.

| Antes | Agora |
| --- | --- |
| `switch` e botão Auto | Só o `switch`; coincidir com o sistema remove a escolha salva |
| Chip com 46 px de altura visual | Trilho de cerca de 28 px, como o do `switch`, com toque de 44 px |
| Controles à esquerda em telas largas e separados nas pequenas | Chip e `switch` juntos à direita em todas as larguras |
| Nome do site como link da Home no cabeçalho; idioma no terceiro foco | Sem esse link; idioma no segundo foco |
| Contato com `h1` grande, cena no meio e lista de links | Opção A · Horizonte: pergunta em destaque, canais em blocos e cena no fim |
| Sobre sem cena | Sobre com cena própria |
| Marcos nas cenas, destacados uma vez na Home | Cenas sem marcos e sem animação |

**Ajuste técnico, na mesma data:** a coluna de leitura de Sobre (RS1) passa de até 72 caracteres para 648 px (`40.5rem`), a largura já publicada, para a entrada da Geist não mudar o visual. São cerca de 75 a 85 caracteres por linha.

### Conteúdo versionado

Contrato com os acréscimos da P4c e da P4d indicados na fatia que os introduz:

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
  text: Localized<{
    organization: string; role: string; summary: string; results: string[]
    homeLinkLabel?: string // P4d
  }>
}
type Project = {
  id: string; stack: string[]; links: { github?: string; live?: string }; featured: boolean
  type: "web" | "mobile" | "api" | "library" | "other"
  text: Localized<{
    slug: string; title: string; description: string
    linkLabels?: { github?: string; live?: string } // P4c
  }>
}
type Site = {
  channels: Localized<Channel[]>
  contactCopy: Localized<{ heading: string; body: string }> // P4d
  blogInNavigation: Record<Locale, boolean>
  privacyNotice: Localized<{ stored: string; purpose: string; retention: string; erasure: string }>
  shareImage?: Localized<MediaRef> // imagem do site e alt próprios por idioma
}
```

Cada `Localized` declara `en` e `pt-BR`. `null` representa ausência; um objeto presente precisa cumprir o contrato inteiro. `photo` e `shareImage` exigem chave e `alt` não vazio no idioma, mesmo que a chave seja a mesma. Sem imagem autorizada naquele idioma, omitir a referência. Não usar título, nome do arquivo ou texto do outro idioma como descrição.

`professionalLinks` pertence à biografia; `Site.channels` alimenta Contato e os canais da Home. Lista vazia, campo opcional omitido ou versão `null` não produz links. Não herdar entre superfícies ou idiomas.

**Contato no Node.** Na P4i, o wrapper calcula uma única disponibilidade por idioma: há canais ou há formulário habilitado (só desde P4l, conforme RC2). O mesmo mapa decide `200` ou `404`, menu de todas as páginas, seção da Home, alternador, equivalentes de SEO e sitemap. A chave é lida na inicialização. Sem canais e com formulário, a Home aponta para Contato sem inventar canal.

Pré-renderizar as variantes estáticas necessárias no build Node e guardá-las em área privada de `dist/server`, sem cópias, links ou caminhos servíveis em `dist/client`. Nas rotas públicas afetadas, o wrapper seleciona por rota e mapa antes da resolução de arquivo, inclusive para `HEAD` e a 404. Nenhuma URL seleciona variante; recusar acesso direto e aliases, inclusive `index.html` alternativo. Preservar CSP, RUM e cabeçalhos da resposta escolhida. A P4l permite alternar a chave no mesmo digest, sem JS nem rebuild. No build padrão gerar só a versão com a disponibilidade dos canais.

Para foto e compartilhamento, validar caminhos canônicos sob `site/` desde P4a; recusar `blog/`, `retired/`, segmentos vazios ou relativos, escapes e aliases. Na P4m, `content-media`, corpo e par social do artigo só aceitam chaves estritas de RM3, mesmo se o registro do banco disser o contrário.

O repositório é público: aplicar os [critérios editoriais](#insumos-para-publicação) antes de versionar, inclusive para campos compartilhados. O Tailwind não varre `content/`, para o texto não alterar o CSS.

#### Conteúdo de Projetos, Contato e Home

**P4c — Projetos.** Um item com `Project.text[locale]` válido torna a lista disponível no idioma. Percorrer o arquivo sem reordenar. Em `Project.text[locale].linkLabels`, aceitar um rótulo não branco só para uma chave existente em `links` do mesmo projeto. Para cada link, usar `byProject[id][kind]` do idioma, se presente; só na ausência dele, `byKind[kind]` do catálogo. Esses mapas são projeções, não dados a cadastrar. A mesma regra vale na Home. `?tech=` filtra só no navegador (RP2–4, RX6), sem mudar disponibilidade, HTML de origem, canonical da lista ou indexação.

**P4d — Contato.** Pelo menos um canal em `site.channels[locale]` exige `site.contactCopy[locale]` com `heading` e `body` não brancos. Falta ou texto parcial reprova o build, sem empréstimo de outro idioma, de Sobre, da interface ou do SEO. Sem canais, usar `null` para texto ausente. Na rota, o subtítulo e o corpo vêm desse par; o H1 continua genérico. Só a rota recebe o texto longo de Contato. Na Home, mostrar ao final o CTA com o caminho publicado de Contato no idioma e os mesmos canais, na ordem do arquivo. Sem canais na P4d, omitir a seção inteira e a rota.

**P4d — Seleção da Home.** Preservar a redação e a ordem autorizadas. Se uma seleção ficar vazia, omitir também o título e a chamada da seção.

- **Projetos:** na ordem do arquivo, selecionar os que têm texto no idioma e `featured: true`, depois tomar até 3. Não completar com outros itens.
- **Experiência:** `Experience.text[locale].homeLinkLabel`, se presente, é o rótulo não branco que vincula aquele resumo à Home. Selecionar só versões locais com esse vínculo e destino publicado, ordenar por RE1 e só então tomar até 3. Projetar por ID e idioma o `summary` existente e o link com esse rótulo e `href` igual ao caminho publicado de Experiência no idioma seguido de `#` e do ID do item. Não gravar outra cópia do resumo ou da URL. Sem rótulo, a experiência continua na página própria, sem entrar na Home.

Hoje só dois resumos têm autorização para a Home. Não inferir vínculos do histórico, da posição, de outra versão ou da publicação em Experiência. A seleção é editorial, por item e idioma; não fixar IDs nem exigir dois itens no código. A CI verifica a projeção dos arquivos, não concede autorização.

### Textos de SEO por origem

**Implementado na primeira entrega da P4b, só para a Home.** Inclui a separação e a [ativação conjunta](#ativação-dos-textos-de-seo). O aceite é a CI verde dessa entrega: só nela rodam a prova bidirecional de CA-48, as imagens e os navegadores. Antes, `home.heading`, `metadata.title` e `metadata.description` ficavam nos catálogos de interface, iguais na imagem real e na de teste.

**Motivo:** títulos, descrições e identidade são conteúdo do site, não interface. Nos catálogos, a imagem de teste levaria os textos reais, e a CI dependeria deles, contra RG8.

```ts
// Real: apps/web/seo/{en,pt-BR}.json. Teste: apps/web/test/seo/{en,pt-BR}.json.
type SeoFile = {
  locale: Locale // o idioma do nome do arquivo
  home: { heading: string; title: string; description: string }
}
```

- **Um arquivo por idioma, dois por origem.** Os quatro têm o mesmo contrato fechado. Não são um quinto arquivo de `content/`: `SiteContent`, os quatro JSON, seus hashes e a montagem deles não mudam.
- **Sem mudança para o visitante:** a migração leva os três textos atuais de cada idioma sem alterar um byte. `home.title` continua sendo também o nome do site em `og:site_name`, no `WebSite` da Home e no rodapé. Nas próximas páginas, o título da página e o nome do site são valores separados.
- **O que fica nos catálogos:** navegação, tema, idioma, acessibilidade, 404 e H1 genéricos, como "Experiência". As três chaves saem de lá na ativação, sem cópia nem valor de reserva.
- **Sem empréstimo:** nada passa de um idioma, origem ou página para outro, nem do H1 para o título. Esses textos não publicam página: a disponibilidade continua só em RG5.
- **Fora da ativação:** título e descrição de Sobre e Experiência e a identidade de `Person`. Entram só na [ampliação](#ampliação-para-sobre-e-experiência), depois de CA-48. Até lá, o contrato tem apenas `locale` e `home`, e `about` ou `experience` reprova como chave desconhecida.

**Validação.** Os dois idiomas são obrigatórios. Recusar arquivo ausente ou ilegível, sintaxe inválida, tipo errado, campo ausente ou em branco, `locale` diferente do nome do arquivo, chave desconhecida e propriedade repetida no mesmo objeto, inclusive por escape, nos termos de RG4. A repetição é procurada no texto, logo depois da sintaxe e antes de usar qualquer valor. Recusar também texto com U+0000 ou com surrogate sem par, que o HTML em UTF-8 não preserva; a mensagem diz só o arquivo e o campo. Texto aceito não é aparado nem normalizado: aspas, HTML, `</script>`, par válido e U+FFFD escrito de propósito são válidos e cabe a cada saída escapá-los.

**Um leitor, duas mensagens.** Build e [plano das medições](#8-matriz-de-testes) usam a mesma função pura, sem pacotes instalados e sem Zod, porque o job `ci` julga sem instalar nada.

| Quem lê | O que a recusa diz |
| --- | --- |
| Build | Arquivo do idioma e linha e coluna, na sintaxe e em cada repetição; ou o caminho de campos conhecidos. Chaves desconhecidas só em quantidade. Todos os problemas dos dois arquivos de uma vez |
| Plano | Só origem, idioma e, no máximo, um campo do contrato |

Nenhuma das duas repete valor, nome de chave desconhecida, caminho do sistema ou mensagem do parser, nem guarda a causa.

**Procedência.** O build lê sempre `apps/web/seo/`, e `WEB_CONTENT=test` continua sendo a única declaração de massa de teste.

| Build | Como a origem é provada |
| --- | --- |
| Real em cópia (Docker) | Novo argumento interno `WEB_SEO_SHA256`: SHA-256 dos dois arquivos no commit, em ordem fixa, calculados **antes** da cópia. Obrigatório nesse alvo |
| Real no próprio checkout (Vercel, local) | Sem variável, como em `content/`. Recusa a sentinela da massa de teste |
| Teste | Os dois arquivos iguais aos hashes versionados da massa fictícia, em manifesto separado do de `content/`. `WEB_SEO_SHA256` é proibido nesse alvo: presente, o build para |

- **Contexto próprio:** o alvo de teste recebe `apps/web/test/seo/` por um segundo contexto nomeado, `web-test-seo`, montado somente leitura sobre `apps/web/seo/`. O `.dockerignore` exclui `apps/web/test/seo/` do contexto comum, e nunca `apps/web/seo/`, de que o build real precisa. No lugar do contexto há um estágio vazio: sem ele, o build para. O contexto `web-test-content` não é ampliado.
- **Consumo conferido:** as páginas precisam ser geradas dos mesmos bytes que a configuração validou, arquivo por arquivo. Mistura, troca no caminho ou arquivo validado e não usado reprovam.
- **Só na geração:** os textos saem apenas no HTML. Não entram em JavaScript de cliente ou servidor, CSS, mapas, `pages.json`, logs ou configuração em execução. O Tailwind não varre as duas pastas. Vale enquanto as páginas são estáticas: antes de a P4i gerar a Home sob demanda no Node, uma emenda define como esses textos chegam ao servidor, com a mesma prova de origem.
- **Limite:** o contexto do build de teste ainda contém os arquivos versionados do site em etapas intermediárias, cobertos pela montagem. A garantia é sobre os artefatos e as camadas da imagem final.

**Medições.** O plano lê páginas e textos em pares da mesma origem: estático e real usam a real; teste usa a de teste. O formato das partes não muda: títulos, descrições e H1 já saem só como resumo digital.

- **O que o resumo prova:** que a página mostrou o texto esperado naquele campo. Ele não autentica a origem: dois textos iguais têm o mesmo resumo, e isso não é divergência.
- **O que prova origem e idioma:** a [procedência](#textos-de-seo-por-origem) conferida no build, o cenário do plano, a marca de conteúdo, o idioma e o endereço da página. Uma amostra invertida reprova pelo texto quando os textos diferem, como nas sentinelas, e por esses metadados em qualquer caso.

**Não mudam:** API, RUM, `SiteContent`, rotas, sitemap, orçamentos, descritor, manifestos, OCI, imagens publicadas e configuração em execução. `WEB_SEO_SHA256` é só do build e não leva texto nem segredo.

#### Ativação dos textos de SEO

1. **Leitor puro:** função, contrato e testes com textos inventados em memória. Nada o usa, e o site continua lendo os catálogos.
2. **Ativação, em um só conjunto:** os quatro arquivos, a remoção das três chaves, as páginas, a prova de origem e consumo, o plano, o Dockerfile, o `.dockerignore`, os scripts de build (`docker buildx build` e Bake) e os testes que copiam o aplicativo. Metade disso deixaria textos em dois lugares ou uma imagem com origem misturada. No mesmo conjunto, a medição passa a ler o que o DOM guarda: `document.title` apara e junta espaços, então preferir o `textContent` de `<title>` e documentar a normalização do HTML que ainda for necessária. O leitor não muda por isso.
3. **Sobre e Experiência:** só depois da ativação e de a prova bidirecional de CA-48 passar, conforme a [ampliação](#ampliação-para-sobre-e-experiência). Nenhum texto real novo é versionado antes disso.

A reversão é do conjunto inteiro, porque o passo 2 não muda dados persistidos, URLs nem formato de release.

#### Ampliação para Sobre e Experiência

**Aprovada para implementação; ainda não implementada.** É o passo 3 da [ativação](#ativação-dos-textos-de-seo) e só começa depois de CA-48 passar. Não muda a ativação da Home nem autoriza publicar conteúdo: cada item e versão segue os [critérios editoriais](#insumos-para-publicação), fora do build.

Cada arquivo mantém `locale` e `home` obrigatórios e passa a aceitar somente mais dois blocos:

```ts
type SeoFile = {
  locale: Locale
  home: { heading: string; title: string; description: string }
  about?: { title: string; description: string; person: { name: string } }
  experience?: { title: string; description: string }
}
```

- **Destino:** `title` e `description` de cada bloco saem sem alteração na página, no Open Graph e no Twitter. `home.title` continua sendo o nome do site. Nada é herdado ou concatenado.
- **H1:** genérico, do catálogo tipado. Reusar `nav.about` e `nav.experience` só se o texto for idêntico; senão, criar chave própria. A rota vem do [registro](#rotas-e-urls) e não se repete no JSON.

**Ordem:** conteúdo válido (RG4) → disponibilidade por ID e idioma (RG5) → conferência do SEO → geração. Metadados não criam nem suprimem página. Sem autorização para um campo mínimo, omitir a versão e o bloco dela; não completar com tradução nem tratar erro de arquivo como ausência.

**Disponibilidade e geração são distintas.** O mínimo de conteúdo local, tabela de [insumos mínimos](#insumos-para-publicação) e abaixo, decide se a página existe naquela origem e idioma, com a rota habilitada em `sitePages`. O bloco de SEO decide se ela é gerada: falta de bloco com corpo válido é **erro**, nunca `404`.

- **Sobre:** perfil válido com `biography` não vazia torna a página disponível. `headline` e `introduction` são obrigatórios e não brancos em todo perfil presente, mas não aparecem em Sobre, e a Home não muda por isso. Perfil só com biografia é erro de conteúdo. Perfil `null`, ou válido com biografia omitida ou `[]`, é ausência.
- **Experiência:** ao menos um item válido com texto no idioma torna a página disponível. Lista vazia, ou só com versões `null` no idioma, é ausência.

O bloco de SEO é obrigatório se, e somente se, a página estiver disponível naquela origem e idioma. Omiti-lo com o mínimo presente reprova o build; emiti-lo sem o mínimo também. A tabela vale só para entradas válidas:

| Mínimo local | Bloco omitido | Bloco completo |
| --- | --- | --- |
| Não | Ausência legítima: listar no build, `404` bilíngue, fora de menu, sitemap e equivalentes | Erro: SEO sem página |
| Sim | Erro: falta o SEO | `200` direto no caminho registrado |

Omitir é não ter a chave. Bloco `null`, parcial, em branco, com chave extra ou de tipo errado sempre reprova.

**`Person`, só em Sobre:** `person.name` é explícito em cada versão e exatamente igual nas duas, se ambas existirem na mesma origem. Nunca buscar o nome no par. Emitir um único JSON-LD, escapado por `jsonForScript`, com exatamente `@context` (`https://schema.org`), `@type` (`Person`) e `name`. Foto de perfil e imagem social têm autorizações distintas por idioma, e nenhuma delas permite ligar a imagem a `Person`. Experiência não tem JSON-LD; `WebSite` continua só na Home.

**Leitura e conferência cruzada:** build e plano usam as mesmas funções puras, sem dependências, nesta ordem: sintaxe → chave repetida no texto original, já decodificada, em qualquer profundidade → forma fechada → presença dos blocos e igualdade do nome. As regras de texto e de [diagnóstico](#textos-de-seo-por-origem) são as mesmas da ativação.

**Forma do conteúdo no plano:** antes de montar os mapas, o plano confere nas duas origens a forma que consome, sem pacotes instalados.

- `profile` e o `text` de cada experiência têm as chaves próprias `en` e `pt-BR`, cada uma `null` ou objeto completo.
- `experience` é lista. Conferir ID, início, fim explícito ou `null`, tecnologias e resultados não vazios, textos obrigatórios não brancos, opcionais presentes e os pares de foto e de link. O rótulo do link vem de chave conhecida do catálogo.
- Idioma omitido, estrutura inválida ou falha de leitura param o plano, mesmo que mapa e SEO também omitam a versão. Nunca convertê-los em `null`, `[]` ou ausência.
- O build conserva a validação integral com Zod, inclusive datas, URLs e unicidade.

**Não mudam:** API, `SiteContent`, orçamentos, barreiras da imagem de teste, release e RUM, que até a P4i continua a classificar as duas páginas como `not_found`.

#### Ampliação para Projetos e Contato

Depois da ativação e da [ampliação da P4b](#ampliação-para-sobre-e-experiência), acrescentar ao mesmo `SeoFile` fechado, nas duas origens, apenas o bloco da respectiva etapa:

| Etapa | Campo de `SeoFile` | Condição de publicação na origem e no idioma |
| --- | --- | --- |
| P4c | `projects?: { title: string; description: string }` | Rota habilitada e pelo menos um projeto com texto local, mesmo sem destaque ou links |
| P4d | `contact?: { title: string; description: string }` | Rota habilitada e pelo menos um canal local, com o conteúdo validado em RG4 |

Em cada etapa, aplicar a [tabela de presença da P4b](#ampliação-para-sobre-e-experiência): bloco completo e obrigatório se, e somente se, a página estiver publicada. Recusar bloco antecipado, excedente ou inválido. Cada página tem título e descrição próprios, independentes entre si e do H1, usados também em Open Graph e Twitter. H1 genérico do catálogo local, sem `heading` em nenhum desses dois blocos. Não concatenar, copiar de outra página nem deduzir da primeira ficha ou de `contactCopy`.

Na P4d, só muda a escolha do **H1 efetivo** da Home (RG7). Validar `seo.home.heading` e conferir a origem e o consumo do arquivo mesmo com perfil. Nesse caso, não renderizar a reserva, nem escondida, e não usá-la como evidência da apresentação. Com perfil `null`, o mesmo campo volta a ser visível. O título de SEO, o nome do site, o rodapé e `WebSite` continuam independentes dessa escolha.

**Dependência futura (P4i/P4l):** antes de oferecer o formulário sob demanda sem canais, definir a origem local do SEO e do texto de Contato para esse caso.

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
- **Slots:** a web tenta o último slot que respondeu. Socket ausente, conexão recusada, corte, resposta inválida ou `503` levam ao outro na hora. Com 1 s sem resposta íntegra, perguntar também ao outro. Cada slot no máximo uma vez por busca; usar a primeira resposta válida inteira e cancelar a restante. `400`, `404` do detalhe e `409` são definitivos, sem nova tentativa.
- **Prazos:** uma página tem 2 s no total para todas as leituras. Trocar de slot, iniciar o detalhe ou compartilhar busca não reinicia o relógio. Recuperar a página só se a resposta válida chegar no prazo restante. Esgotado o tempo, aplicar os [estados](#estados): `503` sem prova local, `404` sem sugestão se só ela faltar, Home `200` sem artigos. A busca lógica pode alimentar o cache até 5 s desde seu início, somando os slots, sem mudar a resposta já dada. Depois, cancelar e ignorar retorno tardio. Pausa de RN9 só após falha da busca inteira. Resposta de até 2 MiB.
- **Filtros:** aceitar no máximo um slug válido por tipo. Na API, chamar `listTerms(ctx, { language, kind, scope: "public" })` para cada tipo pedido. A v0.7.0 não pagina termos. Examinar o resultado integral autorizado e resolver por igualdade de tipo, slug e idioma. Ausência comprovada devolve lista vazia completa, sem `listPublished`; erro ou ambiguidade não prova ausência. Passar os IDs encontrados juntos a `listPublished` (`category`, `tag`); sem filtro, dispensar a resolução. Não enviar o catálogo à web.
- **Toda leitura do canal, em cada slot:** uma montagem por chave de cada vez; até 2 das 4 conexões do pool dedicado para listas, reservando as demais aos artigos. Iniciar `REPEATABLE READ` **antes** de conferir `content_release`. Da leitura do estado do canal (sem travar a linha) ao resultado, usar uma única conexão e fotografia por montagem, vinculando todas as chamadas de `Store.transaction` à transação externa, sem novo checkout ou commit intermediário. Incluir versão da política, autorização, `lockPolicyVersion`, resolução de termos, páginas e decisões por artigo e idioma. Não usar `READ ONLY` (a primeira linha de `policy_versions` pode exigir `INSERT`).
- **Detalhe por slug:** essa regra cobre a [leitura completa de `getPublished`](https://github.com/alfredo-petri/scriptum/blob/5ec84a539b52f32fd2a9fe02c033b7c06e6f4247/src/core/service.ts#L2083-L2132): resolução inicial do slug, autorização do artigo, reconferência do slug, revisão, datas, termos localizados, mídia e autorização dos `alternates`. Só `not_found` nessa fotografia com canal aberto produz `404`, inclusive quando a biblioteca oculta uma publicação inacessível. Uma leitura que verificou a abertura antes da reserva pode devolver a fotografia anterior inteira ou falhar, nunca misturar a autorização anterior com dados pendentes.
- **Paginação:** seguir o cursor opaco em páginas de 50 até `null` (inclusive página extra após 300) ou até provar excesso. Só marcar `complete: true` após esgotar a consulta sem exceder 300 ou provar ausência do termo. Página curta sozinha não prova fim. Não juntar resultados de slots ou transações diferentes.
- **Liberação de lista ou detalhe:** limitar a montagem inteira na API a 5 s desde a admissão, incluindo espera pelo pool, política, travas e término da transação. Cada consulta usa no máximo 1 s ou o saldo menor. Respeitar cancelamento do cliente e RD10; como o Scriptum não recebe sinal, parar entre chamadas e limitar também a consulta em curso. Só entregar `200` ou `404` após commit. Em conflito de serialização, erro de política, timeout, cursor repetido ou inconsistência, descartar a montagem inteira (`503`). Nem `409` nem falha entram no cache ou provam ausência. Fazer rollback se possível; devolver uma única vez a conexão comprovadamente livre ou descartá-la se perdida, em estado incerto ou sem tempo para limpar. Não manter espera ou conexão órfã após cancelamento.
- **Por página de artigo:** no máximo uma lista e uma busca por slug por idioma (até quatro buscas lógicas, cada uma sujeita à troca de slot), dentro dos mesmos 2 s. Com duas listas completas em cache, slug ausente nas duas não gera busca direta. Até duas buscas simultâneas por processo fora das listas. Requisições iguais compartilham a busca; guardar `200` e `404` por até 10 s por chave, sem renovação antecipada das negativas. Contar chaves e respostas nos 8 MiB de RN9; falha pausa 2 s, não prova ausência.

**Limites no fio.** JSON compacto em UTF-8, sem escapes opcionais. `WireSummary` é `PostSummary` com datas ISO e `title` e `excerpt` substituídos por `titleBase64` e `excerptBase64` (Base64 canônico do UTF-8). Só o transporte usa essa codificação. Com os [limites da v0.7.0](https://github.com/alfredo-petri/scriptum/blob/5ec84a539b52f32fd2a9fe02c033b7c06e6f4247/src/core/validation.ts#L8-L30), escapes JSON podem custar 6 bytes por unidade UTF-16. Em Base64, 300 + 1.000 unidades bem formadas custam até 5.200 bytes; slug ASCII até 200, UUID, datas, campos e pontuação mantêm cada resumo abaixo de 6 KiB. Os 300 e o envelope cabem em 2 MiB. O detalhe sem Base64 cabe em 700 KiB: documento JSON até 512 KiB sem dupla serialização, até 40 termos projetados (8 categorias e 32 tags), textos, SEO, descrição social dentro dos 16 KiB de `metadata` e um equivalente.

Conferir bytes efetivos antes de enviar e ao receber, `Content-Length` exato, esquema, UTF-8, decodificação estrita, IDs únicos e `count` igual ao número de itens enviados. **`complete: false` é uma resposta íntegra com 300 itens e excesso de publicações comprovado**: guardar e renovar com a flag até o chamador, nos mesmos limites de RN9; nunca prova ausência. Truncamento, excesso de bytes, contagem incompatível ou `complete` ausente não são esse caso: invalidam a tentativa inteira. Não guardar nem usar como negativa.

### Configuração

| Variável | Serviço | Forma exata | Quando é obrigatória |
| --- | --- | --- | --- |
| `API_CONTENT_SOCKET_PATH` | API | `/run/portfolio/content/a.sock` ou `/run/portfolio/content/b.sock`, com a mesma letra de `API_SOCKET_PATH` | Opcional na P4g: sem ela, a API não abre o canal. A P4h a torna obrigatória com `PORTFOLIO_RUNTIME_ENV=production` |
| `WEB_CONTENT_SOCKET_DIR` | web | Exatamente `/run/portfolio/content` | Criada na P4h, já com a infraestrutura e obrigatória em `production`. Fora dela, a ausência equivale a canal fora do ar |
| `CONTACT_FORM_ENABLED` | web | `true` ou `false`; outro valor impede o início | Nunca; ausente equivale a `false` (P4l). Manter desligado em produção até D3. `true` sem o aviso não impede o início (RC2) |
| `R2_PUBLIC_URL` | web e job `content` | Origem HTTPS exata, sem barra final, diferente de `PUBLIC_ORIGIN`; em produção, `https://media.alfredopetri.dev.br` (D2) | Nunca na web (RM5); no job, com os outros `R2_*` |
| `R2_ENDPOINT`, `R2_BUCKET_NAME`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY` | Só o job `content` | Nomes do [guia de storage](../aicontext/integracoes/storage.md). Token de leitura e escrita de objetos, restrito ao bucket de mídia | Todos ou nenhum (P4m). Sem eles, `content-media` e artigo com imagem são recusados; artigo só com texto funciona |
| `PORTFOLIO_EDITOR_PASSWORD` | Provisionamento | Como as demais senhas de papel | Em `db:provision-roles`, desde a P4n, que muda no mesmo PR o pacote `config/` e o roteiro de restauração |

O job `content` usa UID/GID 10005, com área de entrada e saída `/var/lib/portfolio/content` (`0700`, mesmo dono). Além de `x-firewall-gate` e da trava de despacho da P4m quando aplicável, montar só arquivos regulares necessários ao comando, `0600` desse UID, sem links: `--file`, `--origin-list` e plano protegido da P4p somente leitura; `--out` novo, criado antes pelo roteiro, gravável só na exportação. A lista fica nessa área por `$ID`, separada de `$WORK` (`/var/lib/portfolio/restoration/$ID`). Não montar diretórios, registro do host ou segredos de restauração. O controlador confere as cópias de entrada contra o plano validado com o operador. A restauração não recebe credenciais do inventário.

Na fatia que introduz cada job ou variante, atualizar juntos os inventários fechados de serviços e jobs, imagem, UID, perfil, comando, redes, variáveis, montagens, endurecimento e gate no Compose, validador (`JOB_SERVICES` e mapas associados), roteiro, fixtures e provas de release. Incluir `content` desde P4n, exportação e planos na P4p e os dois lados da trava de despacho na P4m. No roteiro integrado do #36, atualizar também entradas de confirmação e inventário esperado dos jobs (`command-inputs.ts`, `runbook-expected.ts`), inclusive nas retomadas. Conferir os jobs reais na manutenção, inclusive avulsos fora do systemd.

**Trava de despacho (P4m):** no host único, provisionar um arquivo regular vazio e permanente em sistema de arquivos local, fora da área editorial, sob controle do administrador. Montar o mesmo arquivo somente para leitura em `content` ao executar `content-media` e em `migration` ao executar `revoke-grant`. Validar identidade do arquivo, acesso dos dois UIDs, `flock` na imagem e exclusão real entre contêineres. Sem substituir o inode, criar cópia privada ou aceitar link. Ativação e rollback exigem versões compatíveis dos dois comandos: não admitir outra via de revogação concorrente sem a trava.

Só comandos que precisam do bucket recebem `/etc/portfolio/content-media.env` (`0600`) por `env_file`, sem montar o arquivo. O validador recusa `PORTFOLIO_R2_*` no job, credencial `R2_*` em outro serviço e bucket igual ao de backup.

### Comandos do operador

O [cliente do operador](#cópia-pelo-operador) conduz as operações protegidas e a reconciliação. Os comandos de banco rodam no job `content` do Compose: imagem da API, login `portfolio_editor`, `net-migration-pg` e, só para o bucket, `net-egress-r2`. Exigem `owner` ativo, exceto `export` do roteiro e `close`, auditados como sistema. `close` continua disponível diretamente no servidor. Nem a simulação nem `review` liberam operação pendente.

**Ativação real.** P4n habilita `draft` e `list`. Permite ainda preparar termos se o cliente comprovar a instalação inédita na autoridade vigente, sem restauração nem ativação da P4p. Testar publicação e retirada só em fixtures isoladas. Desde P4n, recusar preparo sem essa prova, inclusive após rollback. Registrar a ativação da P4p no inventário antes de admitir a primeira operação protegida. A partir daí, todo `term`, assim como `publish` e `withdraw`, exige roteiro protegido e intenção vigente, inclusive em execução direta, sem uso público atual ou com canal fechado. Recusar antes do primeiro efeito se faltar proteção. Durante conferência permitir só retirada e reparo de termos protegidos entre essas escritas. Fora dela exigir geração conferida.

| Comando | Efeito | Código | Resultado |
| --- | --- | --- | --- |
| `content-post term --file <termo.json>` | Cria, traduz ou corrige categoria ou tag: `{ id?, kind, en?, "pt-BR"? }`, com `name` e `slug` por idioma. Com ID, conferir tipo e alterar somente os idiomas indicados | Sim na P4p | `termId` |
| `content-post draft --file <artigo.md>` | Cria o artigo ou, com `id` no cabeçalho, uma nova revisão | Não | `postId`, `locale`, `revisionId` |
| `content-post list [--post <id>]` | Sem opção, as publicações; com ela, cada idioma do artigo com a revisão atual e a publicada. A v0.7.0 não lista rascunhos sem o ID | Não | IDs, slugs e estados |
| `content-post publish --post --locale --revision` | Envia à revisão, aprova e publica. Após falha, reconciliar antes de continuar da etapa comprovada | Sim | `revisionId` |
| `content-post withdraw --post --locale` | Retira do ar só nesse idioma, preservando a revisão e o histórico | Sim | Chaves das imagens sem uso |
| `content-media upload --file <imagem>` | Valida, grava no bucket e registra | Não | `key`, `width`, `height` |
| `content-media remove --key` | Marca em definitivo e apaga imagem sem uso (RM6); a simulação não grava | Sim | `key` |
| `content-channel export --restore-id <ID> --out <arquivo>` | Só no passo 2 da restauração vigente: bloqueia, drena e fotografa a [projeção completa](#referência-entre-ciclos), inclusive taxonomia; a origem determina se pode servir de referência | Não | Quantidade |
| `content-channel review [--origin-list <arquivo>] [--origin-lost]` | Compara sem mudar nada | Não | Vetos, diferenças, lacunas e situação das imagens (P4m) |
| `content-channel open [--origin-list <arquivo>] [--origin-lost] [--accept …]` | Repete a conferência e abre o canal | Sim | O que ficou público |
| `content-channel close [--restored]` | Fecha em até 10 s sem tomar a trava consultiva. Cria a linha se faltar. Com a opção, grava `restored`; sem ela, preserva `restored` ou grava `closed`. Sempre incrementa a versão; preserva identificadores e bloqueio existentes | Não, por ser a saída de emergência | Estado |

- **Republicação (P4n/P4p):** após [retirar na v0.7.0](https://github.com/alfredo-petri/scriptum/blob/5ec84a539b52f32fd2a9fe02c033b7c06e6f4247/docs/publishing.md#L66), a revisão retirada continua `published` no histórico, mas `publishedRevisionId` fica `null`. [Reenviá-la à revisão ou publicá-la](https://github.com/alfredo-petri/scriptum/blob/5ec84a539b52f32fd2a9fe02c033b7c06e6f4247/test/c11-unpublish.test.ts#L25-L40) dá `conflict`. Usar `draft` com o mesmo `postId`, idioma e slug para criar nova revisão, mesmo com conteúdo idêntico. Submeter, aprovar e publicar essa revisão com `expectedPublishedRevisionId: null`. O GUID não muda; reiniciar as duas datas e a ordenação só nesse idioma. Preservar os vetos e a confirmação protegida da P4p.
- **Primeira abertura:** no provisionamento original, registrar uma única vez na autoridade externa a instalação inédita, vinculada a ambiente, organização, host, volume e banco. Exigir procedência positiva no inventário de implantação e roteiro de restauração, sem troca, geração anterior ou pendência. Conferir com o papel de migração ausência de publicações e histórico de publicação; admitir preparo de termos e rascunhos. Guardar referência vazia explícita. Na P4p consumir essa prova pelo protocolo de intenção e recibo. Ausência de registro, banco vazio ou `closed` não bastam. Nunca emitir de novo em migration, restauração ou troca de equipamento. `merge` sempre invalida esse caminho no destino.
- **Origem:** para reabrir sem restauração, exigir linha e geração conferida coincidentes com a ponta externa vigente, sem pendência. Em `restored`, identificação divergente ou cópia física marcada, `review` e `open` exigem exatamente as provas da [sucessão](#referência-entre-ciclos): `--origin-list` extraída pelo controlador do pacote vigente para a referência exigível e `--origin-lost` só para a perda real registrada, juntos se houver referência e lacuna. Recusar opção indevida, inclusive na abertura inicial. Divergência entre autoridade, host e banco exige reconciliação; não confiar em `closed` recriado nem inferir perda de arquivo ausente.
- **Confirmação:** `--dry-run` mostra plano e código; `--confirm <código>` exige o mesmo plano, concessão, estado, versão, geração, sequência, provas, vetos e projeção completa. Só a reserva inicial que previa ausência aceita `INSERT` sem conflito. Após as chamadas externas, a transação de `open` revalida a concessão, depois trava `content_release` com `FOR UPDATE`. Recalcular a projeção sob a trava editorial, inclusive ocupantes de slug e ausências. Recusar bloqueio, mudança alheia à reserva ou linha desaparecida. Gravar abertura, identificadores, geração, recibo e auditoria juntos, com leitura ainda suspensa até a consolidação. `term` protegido invalida o plano mesmo sem mudar revisão. `close` anterior à conferência invalida o código, mesmo de `closed` para `closed`; se chegar depois da trava de linha, fecha logo após o commit.
- **Revogação (RD11):** fixar o ID da concessão inicial. Em cada transação protegida, inclusive nas etapas do Scriptum, o adaptador do host relê essa mesma concessão da organização com `FOR SHARE` na conexão da escrita, antes de travar política ou conteúdo. Exige `owner` ativo até o commit; outra concessão não serve. A autorização prévia da biblioteca não basta. `revoke-grant` mantém a ordem da P3: organização (`FOR NO KEY UPDATE`), concessão (`FOR UPDATE`), commit; só depois toca na política. A edição não trava a organização.
- **Saída:** uma linha JSON no stdout do cliente, `{ ok, command, result }` ou `{ ok: false, error: { code, line?, key? } }`. Código `0`, concluído ou simulado; `1`, recusa, falha ou `pending_review` para resultado incerto, sem induzir repetição; `2`, argumento ou arquivo inválido. O fluxo de prova é separado dessa saída.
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

**XML 1.0.** Na P4n, validar título, resumo e demais campos destinados a XML antes de gravar o rascunho e ao publicar. Conferir o texto de entrada e os valores decodificados, inclusive escapes YAML, antes de normalizar ou aparar. Aceitar apenas `U+0009`, `U+000A`, `U+000D`, `U+0020–D7FF`, `U+E000–FFFD` e `U+10000–10FFFF`. Recusar com `invalid_file` e campo ou linha. Na P4k, validar novamente antes de serializar e escapar XML. Se um item legado for inválido, omiti-lo só do documento afetado, emitir evento sem texto, slug ou URL e prosseguir com os demais elegíveis. Não suprimir caracteres, substituí-los ou gerar referências numéricas proibidas. Não alterar a lista, o artigo nem `complete` por causa do feed.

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

Aprovadas com esta spec ([registro](https://github.com/alfredo-petri/portfolio/pull/39#issuecomment-8172179436)). Cada fatia aplica as suas.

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
| 8.1, 8.2, T31 e T41 | Contagens de `app`, `auth` e `pgboss`; roteiro da P3x | Acrescenta `scriptum` e `app.content_release`, baseline versão 2, manutenção nas duas topologias, barreira editorial, `restored` no `merge` e [prova externa por operação](#cópia-pelo-operador). Ensaiar perda da VPS e parada, sem mudar R2, eliminações, RPO ou RTO |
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
- **RA7.** Na [direção alpina](../aicontext/identidade-visual.md#direção-de-arte-das-cenas), a abertura da Home mostra uma montanha nevada junto à apresentação (RG7, RH1). Retomar o motivo discretamente em Sobre, Experiência e Projetos e concluir em Contato. Cenas estáticas e sem marcos, sem adiar leitura ou interação. Reservar espaço; a decoração não exige JS, não recebe foco, não intercepta controles nem transmite informação exclusiva. *(navegador)*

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

### Evidência do corpo de Sobre e Experiência

**Aprovada para implementação; ainda não implementada.** Acompanha a [ampliação](#ampliação-para-sobre-e-experiência). Só a Home atual pode ter apenas o H1 como corpo.

**Esperado e observado são independentes.** Antes da resposta, cada plano relê conteúdo e SEO da mesma origem (estático e real usam a real; teste usa a de teste) e os catálogos do idioma, e projeta o corpo sem consumir a saída da interface. `readPageState` lê só o documento da própria navegação de RF1, no Lighthouse, ou de RF2, após a prontidão. Ela não recebe o esperado, não faz segunda visita e não usa marcador de prova, JSON oculto nem RUM como substituto.

**Comparação dos textos:**

- **Título e descrição:** `textContent` do único `<title>` e `content` da descrição, com os espaços preservados e só a conversão de CRLF e CR para LF que o HTML faz. Não usar `document.title`.
- **H1:** único e visível em `main`, com prova separada da do corpo.
- **H1 e textos do corpo:** comparar o `innerText` de cada folha visível com o texto projetado. Nos dois lados, reduzir cada sequência de TAB, LF, FF, CR e espaço a um espaço ASCII e retirar só esse espaço das pontas. Preservar NBSP, caixa, acentos e pontuação. Não aplicar isso a atributos, IDs ou arquivos, nem unir folhas.

**Formato:** `PageBody` é uma sequência não vazia de tuplas de textos não vazios, com o tipo literal primeiro e tamanho fixo por tipo. Abaixo, `+` é uma ou mais ocorrências e `?`, grupo inteiro opcional. Percorrer na ordem do DOM, sem agrupar por seletor, reordenar ou eliminar repetições. O rótulo esperado vem da chave do catálogo de cada função; o observado, do texto exibido.

**Sobre,** na ordem do perfil local, sem `headline`, `introduction` ou canais do site:

```text
["photo", src, alt]?
["paragraph", texto]+
(["specialties", h2]       ["specialty", item]+)?
(["credentials", h2]       ["credential", item]+)?
(["professionalLinks", h2] ["link", textoVisível, href]+)?
```

- Lista ausente ou vazia omite também o título dela.
- `href` é literal e o texto é o rótulo do canal no catálogo. Se outro link do perfil tem o mesmo rótulo e URL diferente, **todos** os ambíguos mostram `rótulo (URL)`, sem o `mailto:` inicial. Comparar por rótulo, não por tipo. URL idêntica não é ambígua.
- Foto só com `photo` no idioma e origem pública de mídia: `img` visível, `src` absoluto resolvido da chave e `alt` exato, lidos como atributos. Sem essa origem, como na P4b, não há imagem nem tupla.
- `shareImage` é independente: aparece só nas tags de RX1, nunca no corpo.

**Experiência,** repetida por `ol > li > article`, só com as versões do idioma e na ordem de RE1:

```text
["role", articleId, h2] ["organization", texto]
["period", ddVisível]   ["start", texto, datetime]
(["closed", textoDireto, textoFim, datetimeFim] | ["open", textoDireto])
["summary", texto]
["results", h3]         ["result", item]+
["technologies", h3]    ["technology", item]+
```

- `articleId` é o ID exato, único no documento.
- O período esperado é `início – fim` ou `início – atual`, este no idioma, com os espaços. Observar o `innerText` inteiro de `dd` e os nós reais, sem recompor o período a partir dos `time`. Depois do primeiro `time`: se fechado, o texto direto `–` e um segundo `time`; se aberto, o texto direto `– atual` e nenhum outro `time`. Juntar só fragmentos contíguos desse texto direto, antes de normalizar espaços, e ignorar comentários de renderização.
- Nas datas, texto, `datetime` e fonte são iguais.
- Resultados são do idioma e tecnologias são compartilhadas, ambos na ordem das listas e com H3 próprio por função.
- O rótulo do período, só para leitor de tela, tem teste acessível próprio. Nem ele nem a trilha decorativa contam como texto visível.

**Visibilidade:** na mesma navegação, exigir estrutura, ordem, quantidade, folhas completas e atributos no lugar. Reprovar falta, sobra, troca entre fichas ou seções, leitura incerta e ocultação objetiva, conferida também nos ancestrais: `hidden`, `display: none`, `visibility: hidden` ou `collapse`, opacidade zero, folha sem caixa positiva. O retângulo positivo (`Range`) é exigido só para texto direto significativo; espaços que o HTML colapsa não precisam de retângulo. Conteúdo abaixo da dobra é válido. `innerText` sozinho não comprova visibilidade. O job `ci`, sem pacotes, refaz o esperado e julga as evidências; ele não inspeciona pixels.

**Resumo:** aplicar o `proofOfBody` da versão 13 à sequência inteira, em cada lado. O formato das partes não ganha campo nem delimitador. Divergência vira `OTHER` e leitura impossível vira `null`; ambas reprovam. Só saem resumos coincidentes, nunca texto, URL editorial, ID de item, causa, relatório bruto ou anexo. Resumo igual não autentica a origem.

### Evidência de Projetos, Contato e Home

Na P4c e na P4d, estender a [prova de Sobre e Experiência](#evidência-do-corpo-de-sobre-e-experiência) em RF1 e RF2. Usar a mesma v13, sem mudar o formato das partes. Antes da visita, o plano e, no julgamento, `ci` projetam os valores a partir dos arquivos da origem (`static` e `real` → site; `test` → teste), do catálogo local e dos caminhos publicados, sem reutilizar seletores de itens, rótulos resolvidos ou saídas da UI. Conferir a forma consumida em todos os itens e idiomas, inclusive os não exibidos, antes de filtrar. Falha de leitura, idioma omitido, vínculo incoerente ou campo inválido não equivalem a ausência.

| Página | Prova do H1 único e visível, separada do corpo | Prova do corpo visível, em ordem |
| --- | --- | --- |
| Projetos | H1 de Projetos do catálogo | Contagem, rótulo e valor visível do filtro, fichas locais na ordem do arquivo e aviso com link para o outro idioma quando aplicável (RP4) |
| Contato | H1 de Contato do catálogo | `heading`, `body`, canais locais com rótulos, endereços visíveis e destinos, sem formulário |
| Home | Na P4b e na P4c, `seo.home.heading`; a partir da P4d, `headline` se houver perfil local, senão `seo.home.heading` | Na P4d, `introduction`, especialidades, projetos destacados, resumos vinculados, CTA de Contato e canais, só onde couber por RH1. Sem repetir o H1 nem o texto longo de Contato |

**Tuplas de `PageBody` (v13).** Projetar os grupos na ordem da tabela para cada página e confrontá-los com as folhas na ordem do DOM. Repetir por item, sem juntar listas, seções, fichas ou links. As tuplas abaixo descrevem a comparação em memória, sem novos campos emitidos nem mudança na redação autorizada.

```text
["section", título]                 ["cta", rótulo, href]
["count", texto]                    ["filterLabel", rótulo] ["filterValue", opçãoVisível]
["projectType", tipoLocalizado]     ["featured", selo]?
["project", articleId, título]      ["description", descrição]
["technology", tecnologia]+         ["projectLink", rótulo, href]*
["otherLocale", aviso]              ["otherLink", rótulo, href]
["introduction", texto]             ["specialty", item]
["experienceLink", rótulo, hrefComÂncora] ["summary", texto]
["contactHeading", subtítulo]       ["contactBody", texto]
["channelLabel", rótulo]            ["channelAddress", endereçoVisível, href]
```

- **`ProjectShowcase`:** medir sem `tech`. Projetar a contagem de RP2 a partir dos itens locais, depois o rótulo do `select` e o texto da seleção inicial no catálogo do idioma. No `select` nativo fechado, ler o rótulo da opção ativa, não o valor interno nem a lista de opções. Para essa folha, conferir visibilidade e caixa positiva do próprio `select` e a visibilidade dos ancestrais. Não exigir `Range` do texto da `option` sem caixa própria. Após as fichas, conferir separadamente o aviso, a quantidade e o destino de RP4 a partir dos itens exclusivos do outro idioma. Os demais estados são de CA-10.
- **`ProjectCard`, na lista e na Home:** projetar pelo catálogo local o tipo correspondente a `type` e, só com `featured: true`, o selo. Ambos precedem o título. Seguem título e descrição de `text[locale]`, tecnologias na ordem de `stack` e os links presentes (`*` admite zero), cada qual com o rótulo específico ou genérico conforme o [contrato](#conteúdo-de-projetos-contato-e-home).
  - Para cada ficha, projetar `articleId` a partir do ID do item na origem e da [regra dos fragmentos](#rotas-e-urls), sem usar a função da UI nem o DOM. Observar o atributo `id` literal do `article` que contém a ficha, único no documento. Incluir esse valor na tupla do título em cada lado antes de calcular `proofOfBody`, mesmo com textos e links idênticos. O ID só participa da comparação em memória; não sai no relatório.
- **`HomeHighlights`:** para cada experiência selecionada, primeiro o link com `homeLinkLabel` e o destino local com âncora, depois o `summary` da mesma versão. Na Home, projetar a introdução e as especialidades do perfil local, os títulos das seções presentes e cada CTA na ordem autorizada, com os rótulos do catálogo local e os caminhos publicados.
- **`ContactChannels`, em Contato e na Home:** para cada canal na ordem de `site.channels[locale]`, conferir primeiro o rótulo do catálogo pelo tipo, depois o endereço visível, retirando da URL somente o prefixo inicial `https://` ou `mailto:`. No mesmo link, exigir o `href` literal inteiro, com o prefixo. Só em Contato, antes dos canais, conferir `heading` e `body` de `site.contactCopy[locale]`. Decoração não é evidência de texto.
- Para todos os links, comparar texto visível e `href` literal. A ordem das folhas é parte da prova, mesmo quando os valores coincidem entre fichas.
- Só admitir `HEADING_ONLY` na Home quando o esperado e o observado não têm corpo além do H1. Sem perfil, uma única seção já exige `proofOfBody`; com perfil, `introduction` já o exige. Corpo ausente por erro, invisível, extra ou trocado reprova, mesmo com H1 correto.
- Na mesma navegação, confrontar separadamente os resumos digitais do H1 efetivo e do corpo completo com o esperado da origem. Aplicar as mesmas regras de visibilidade, normalização, `OTHER`, `null` e diagnóstico sem eco. Nenhuma tupla, rótulo, texto, URL de conteúdo ou ID de item sai nas partes, logs ou anexos. A prova de origem continua no build (CA-40 e CA-48).

## 8. Matriz de testes

Cada linha começa com um teste que falha. A natureza diz do que ele precisa; os nomes dos projetos e os shards são definidos fora desta spec.

**Node:** funções, HTML renderizado, builds e servidores em processo. **DOM:** componente React em DOM simulado. **banco:** PostgreSQL 18 real. **Docker:** imagens, topologia, MinIO e `pg_dump`. **navegador:** Playwright sobre as imagens de release, com a web real ou a de teste.

**Exceção de alvo:** esta emenda autoriza o uso de Playwright fora das imagens apenas para a [prova adicional da vitrine](#entregas-visuais-e-transição), sem alterar os alvos das provas existentes. Servir em isolamento os dez HTML gerados com dados fictícios e o CSS da vitrine, sem publicar essa saída nem incluí-la em imagem Docker. Manter todas as provas das imagens e incluir a prova adicional no inventário da CI.

Separar as naturezas por arquivo e distribuir a prova pelas fatias que entregam cada comportamento. Seguir os [projetos e a CI](../aicontext/testes.md#projetos-e-ci), inclusive a prova do navegador efetivo. Para a base normal da `main`, exigir inventário da base exata e última tentativa verde do evento de push mais recente para aquele SHA, conforme [releases](../aicontext/releases.md). A suíte completa roda no GitHub; `ci` decide a integração.

| ID | Verificação | Cobre | Fatia | Natureza |
| --- | --- | --- | --- | --- |
| CA-01 | Caminhos e equivalentes por ID; simular ambos, só `en`, só `pt-BR` e nenhum. Canonical próprio, `alternates` absolutos só para versões publicadas, `x-default` só se houver inglês. Destino de saída não vira tradução | RG1, RG5, RX1, RX2 | P4a | Node |
| CA-02 | Com e sem JS, `aria-current`, links publicados, destino e aviso de RG3. Nas Homes e depois com menus assimétricos, percorrer Tab e Shift+Tab: primeiro foco no salto para `main`, alternador no mesmo ordinal nativo nos dois idiomas, sem controles artificiais. Em Experiência, conferir também os [IDs do layout](#controles-de-sobre-e-experiência) | RG2, RG3, RA2 | P4a, P4b, P4c, P4d, P4j, P4l | navegador |
| CA-03 | Aceitar mínimos, opcionais ausentes, canais e links profissionais distintos por idioma e `null` localizado. Recusar com caminho do campo: idioma omitido, obrigatório ausente, ID ou slug duplicado no escopo, `javascript:`, chave extra, foto ou imagem social fora de `site/` ou sem alt válido, aviso parcial ou em branco. Período `2024`, `2024-03`, mês 13, fim antes do início, precisões diferentes no mesmo ano, futuro e `null`. Propriedade repetida no mesmo objeto, literal ou por escape: recusar com arquivo, linha e coluna de cada ocorrência posterior à primeira, sem nome, valor ou ordem, em qualquer nível e nos quatro arquivos; aceitar a mesma chave em objetos distintos | RG4, RG5, RE2, RC1, RC8, RM3, RX1 | P4a, P4b | Node |
| CA-04 | Build sem material pessoal nem acesso às fontes da pesquisa: preservar Homes e 404, listar ausências sem publicar marcadores. Catálogos com chaves iguais e textos não vazios. Sem página local, nenhum link de menu, par de SEO ou entrada no sitemap para ela | RG5, RG6, RG7 | P4a | Node |
| CA-05 | Build padrão sem variáveis: nenhuma rota sob demanda, formulário, CSP ou RUM; `/blog` é `404`; Home sem artigos | RN1, RH3, RC2 | P4a, P4i | Node |
| CA-06 | Build Node: Home e Contato sob demanda, inclusive Contato sem canais nem formulário respondendo `404`; no padrão, Home estática e Contato apenas com canais. Com formulário desligado, comparar todas as estáticas comuns: HTML igual, salvo metadados de versão e indexação. Ligá-lo sem canais só pode acrescentar o link de Contato ao menu dessas páginas no idioma habilitado. Provar o [isolamento das variantes](#variantes-de-ca-06-ca-19-e-ca-40) | RN1, RC1, RH3, RG2 | P4i, P4l | Node, Docker, navegador |
| CA-07 | Página sob demanda expõe versão, SHA e canonical do descritor, sem `noindex`, com o ambiente de execução limpo | RN2, RX1 | P4i | Docker |
| CA-08 | P4d: provar os dois H1 de RG7 em casos distintos, apresentação com a cena alpina sem exigir biografia ou especialidades, ordem e limites de RH1, CTA e canais ao final quando disponíveis. Conferir os [vínculos e cortes](#controles-de-projetos-contato-e-home) também sem perfil. P4k: 0, 1 e 4 artigos exibem respectivamente 0, 1 e 3; canal ausente, lento e com erro: `200` sem a seção em até 2 s | RG6, RG7, RH1, RH2, RE1, RA7 | P4d, P4k | Node, navegador |
| CA-09 | Sobre sem biografia: `404`; com biografia, funciona sem opcionais. Conferir foto com alt local, a medida de leitura de RS1 e links profissionais só no idioma autorizado, independentes dos canais. Experiência: só itens do idioma, `404` sem nenhum, ordem, período aberto, só ano, `datetime` exato, âncoras iguais para o mesmo ID e únicas no documento. Marcos não substituem datas ou resultados. Aplicar os [controles de Sobre e Experiência](#controles-de-sobre-e-experiência) | RS1, RE1, RE2, RG5 | P4b | DOM, navegador |
| CA-10 | Projetos: ordem do arquivo, `links: {}` sem botões vazios, [rótulos locais e genéricos](#controles-de-projetos-contato-e-home), destaque conforme `featured`, filtro com e sem resultado, tecnologia inválida, limpeza, sem JavaScript, itens só no outro idioma com e sem página neste. `?tech=` só no navegador, canonical da lista, sem `noindex` adicional. Arte não oculta filtros nem altera a grade | RG4, RG5, RP1, RP2, RP3, RP4, RX6 | P4c | Node, DOM, navegador |
| CA-11 | **Rascunho nunca aparece.** Usar sentinelas fictícias distintas em rascunho, revisão, aprovado, nova revisão ainda não publicada, tradução pendente e artigo retirado, inclusive em SEO e alt. Nenhuma aparece em artigo, lista, busca, filtro, Home, feed, sitemap, alternates, dados estruturados, erro, log ou resposta do canal. Conferir também a versão publicada esperada | RB1, RB2, RB9, RD8, RX1, RX3, RX4, RX5 | P4g, P4j, P4k, P4m | banco, navegador |
| CA-12 | Intercalar outro artigo. Atualizar só em `pt-BR` preserva posição e início e muda `updatedAt`. Retirar remove a publicação; republicar o mesmo artigo, idioma e slug com nova revisão aprovada, mesmo de conteúdo idêntico, gera novas datas e o traz à frente sem trocar o GUID. Inglês intacto. Cruzar porta, artigo, lista, Home, JSON-LD, RSS e sitemap (`lastmod`); testar empate e precisão do cursor. Medir [prazos inclusive para termos](#visibilidade-de-ca-12) | RB1, RB3, RB5, RB8, RX3, RX4, RX5 | P4g, P4q, P4j, P4k, P4n, P4p | Node, banco, navegador |
| CA-13 | Lista vazia em um e nos dois idiomas, com status, cache, menu e sitemap; paginação, `page` inválida, busca com acento e com 101 caracteres; categoria, tag e ambas com busca. Slug homônimo por tipo e idioma, inexistente e sem uso: em cache frio conferir resolução pública e zero `listPublished` se faltar termo; em cache quente reutilizar o resultado. Reter a resposta por mais de 200 ms. Com e sem JS, usar teclado e conferir `GET` de documento, título, acesso aos resultados, vazio e nova tentativa após erro (leitor de tela em CA-34). Se houver atualização sem navegar, conferir anúncio de espera e desfecho sem perda de foco | RB1, RB2, RB3, RB4, RX6 | P4g, P4q, P4j, P4k | Node, banco, navegador |
| CA-14 | Artigo com todos os blocos de RB6, sem imagem; tempo de leitura e sumário nos limites; bloco desconhecido afeta só aquele artigo. A imagem é testada em CA-33 | RB5, RB6, RB7, RB10 | P4j | Node, navegador |
| CA-15 | Mesmo slug, IDs iguais ou distintos: `200` local; só mesmo ID pareia, inclusive com slugs distintos. Publicado sem equivalente: avisar e apontar à lista do outro idioma, sem `hreflang` de tradução. Ausente aqui e publicado lá: `404` com sugestão neutra, título e `lang`; rascunho, retirado ou inexistente lá: sem sugestão. Falha local sem prova de ausência: `503`; falha só na sugestão: `404`; canal fechado: `503` | RB9, RB9b, RG3, RX1 | P4j | banco, navegador |
| CA-16 | Título, resumo, código, link, termo e descrição de imagem com HTML, aspas e `</script>` não executam nem quebram HTML, tags sociais, JSON-LD, feed ou sitemap. P4n: recusar `U+0001` literal e via `"\u0001"` no YAML em título e resumo, inclusive nas pontas, sem gravar; repetir em `publish` de revisão legada. Preservar caracteres XML permitidos | RB6, RX1, RX4, RX5 | P4j, P4k, P4n, P4m | Node, banco, navegador |
| CA-17 | P4a: sitemap a partir do registro, imagem sem `content/` com lista correta, sitemap `404` fora de produção no contêiner. P4b: `/about` e `/pt-br/sobre` nos dois builds, com e sem par. P4i: manter no sitemap a Home e, conforme RC1, Contato após a conversão. P4k: ler feeds e sitemaps com parser XML 1.0 estrito; excluir `noindex`. Com `U+0001` legado entre dois itens válidos, conferir omissão só no feed, evento, ordem e textos intactos dos demais. Canal indisponível dá `503` nas rotas de blog, feed e `sitemap-posts.xml`, preservando Home e sitemap das demais páginas | RX3, RX4, RX6, RG5 | P4a, P4b, P4i, P4k | Node, banco, Docker, navegador |
| CA-18 | Cada resposta e perda após commit. Com relógio controlado e mesma chave, testar payload igual e alterado: até 24 h inclusive ou mais tarde sem expurgo, `202` original ou `409`, uma mensagem. Expurgar com 24 h exatas (mantém) e depois (remove); repetir com eliminação antecipada. Após remoção, em casos separados, ambos podem gerar novo ID. Conferir aviso de duplicação possível, texto preservado e nenhuma repetição automática | RC3, RC4, RC5, RC7 | P4l | DOM, banco, navegador |
| CA-19 | P4d: canais só em um idioma, links profissionais só no outro; conferir [texto e canais](#controles-de-projetos-contato-e-home), Home, Contato sem formulário ou `404`, navegação, equivalentes e sitemap. P4i e P4l: exercitar as [variantes no mesmo digest](#variantes-de-ca-06-ca-19-e-ca-40). Conferir os quatro textos localizados junto ao botão; ligado sem aviso, evento e só canais ou `404`. Antes de hidratar e sem JS, nenhum envio por URL. Conferir no roteiro de ativação que a API sozinha não satisfaz D3 | RC1, RC2, RC6, RC8, RX3, RG2, RG3, RG4 | P4d, P4i, P4l | Node, Docker, navegador |
| CA-20 | Sentinelas do contato e da busca ausentes de URL (só o contato), armazenamento, RUM, logs, spans e métricas | RN6, RN8, RC6 | P4j, P4l | navegador |
| CA-21 | Pacote do Contato sem módulos de Node, banco ou acesso | RC3, RF2 | P4l | Node |
| CA-22 | CSP sem violação em todas as páginas, temas, ilhas, formulário e RUM; script injetado é bloqueado; demais cabeçalhos presentes | RN4 | P4i, P4l | navegador |
| CA-23 | Cookie, `Authorization`, `Host` e IP forjados não mudam o HTML; `POST` em página dá `405`; nenhum `Set-Cookie`; quatro modos iguais | RN3, RN7 | P4i | Docker |
| CA-24 | P4e: em `web_vitals` e `js_error`, aceitar os 3 literais antigos e os 12 novos; caminho, slug, busca, filtro e valor desconhecido dão `400` sem eco, registro ou exportação. P4i: comprovar RUM em página estática e sob demanda, inclusive sem `client/index.html`. Na promoção e no rollback, observar pares reais antes, entre e após as trocas; `200` só para pares autorizados pela 004, `400` para os demais, inclusive cruzados, sem vazamento. P4j: lista e artigo sem dados da URL | RN2, RN5, RN6, RN8 | P4e, P4i, P4j | Node, Docker, navegador |
| CA-25 | Migração em banco vazio, sobre a versão atual, repetida, simultânea e interrompida; sem as tabelas, API em `503` e worker em `200`; imagem anterior funciona no banco novo | RD1 | P4f | banco |
| CA-26 | Catálogo igual à seção 4 por tabela, coluna e verbo, para mais e para menos. Cada comando com login real, inclusive rascunho com proposta pendente. Conferir `RETURNING last_position` no contador e `INSERT` puro em `events`. Em eventos, transições e histórico, somente `INSERT`, inclusive identidades; negar leitura até de `id` e `position` dos eventos. Negar ao editorial `UPDATE` de `revoked_at`, contato, sessões, filas e DDL; à API e ao worker, escrita de conteúdo. Contagens e `pg_dump` pelo backup, incluindo `app.content_release` | RD2 | P4f, P4g, P4n, P4p, P4m | banco |
| CA-27 | Backup e restauração com artigos nos dois idiomas; backup pré-migration com a imagem nova e banco ainda sem `scriptum`; baseline versões 1 e 2; alvo com `scriptum` não é vazio; contagem divergente falha | RD3 | P4f | banco, Docker |
| CA-28 | Antes da manutenção, provar a [leitura durante a pendência](#limites-de-ca-39). Após backup, exercitar as duas ordens de retirada e barreira de CA-45. Até o isolamento, inclusive após queda, nenhuma outra edição confirma; `close` e revogação funcionam. Retomar com o mesmo ID; lista trocada ou ID alheio bloqueiam. No destino, página, busca, feed e sitemap não expõem conteúdo antes da conferência. Executar os [ciclos encadeados e a perda do host](#ciclos-de-ca-28-e-ca-46) em T31/T41; conferir auditoria e eliminações `pending`, `done`, `denied` como na P3 | RD4, RD7, RD9, RB1, RB3, RB5, RB8 | P4p, P4m | Node, banco, Docker |
| CA-29 | Derrubar conexões no `BEGIN`, na política, entre páginas e no commit; repetir timeout, cancelamento e falha de rollback mais de duas vezes a capacidade do pool. Provar [fotografia e liberação](#limites-de-ca-39), nenhuma sessão presa e depois 4 leituras simultâneas (2 listas e 2 detalhes). Com o pool preso, contato, autenticação e prontidão respondem | RD5, RD8 | P4g | banco |
| CA-30 | Web real, cache frio: promoção, drenagem, rollback e queda da API sob leitura contínua. Após `503` ou travamento, sucesso se o segundo slot entregar dentro dos 2 s totais. Repetir esgotando o saldo, inclusive em detalhe iniciado após 1 s: conferir `503`, Home sem artigos e `404` quando faltar só sugestão. Web nova com API antiga e o inverso | RD6, RH2, RB9b | P4i, P4j, P4k | Docker |
| CA-31 | Canal nos dois slots: só o UID da web conecta; sem contato, autenticação, administração ou TCP; validador recusa variável, montagem ou slot errado. Promoção: sem contrato de manutenção, ensaio ou digest correto, bloquear. Simular troca efetiva com saída `3` por outro serviço e provar que não se promove o próximo nem se repete a troca | RD6, RD8 | P4h | Node, Docker |
| CA-32 | Artigos e termos: saída, códigos, auditoria, sem `owner`, código vencido, slug alterado, revisão antiga, tradução, 301ª publicação e falha entre aprovar e publicar. Após retirar `p1`, conferir histórico `published`, `publishedRevisionId: null` e `conflict` em `submitForReview` e `publish` de `p1`; só nova revisão aprovada permite republicar conforme CA-12. Markdown: blocos, linha da recusa e campo extra. Revogar entre autorização e transação do Scriptum impede escrita; repetir após falha no avanço da política. Na P4m, criar, editar, traduzir e remover o par social; rejeitar campo isolado, texto em branco e chave não registrada. Uma revisão não muda a imagem pública antes de publicada | RD7, RD8, RD9, RD11, RB1, RB11, RX1 | P4n, P4p, P4m | Node, banco |
| CA-33 | Upload: tipo falso, EXIF, limites, colisão, falha do R2 e sem `R2_*`. Conferir origem, isolamento da credencial e acesso público de leitura. Remoção em uso recusada; sem uso, marcada antes de apagar. Com revisão corrente aprovada e apta a publicar, apagar a imagem ainda registrada e em cache: exigir `image_missing` e nenhuma publicação. Em controle idêntico com imagem presente e sem marca, publicar. Repetir com referência só no corpo e só na imagem social, inclusive em CA-47. Figura informativa com alt local, decorativa com alt vazio; sem objeto ou sem `R2_PUBLIC_URL`, sem deslocamento. Marca vazia, sem listagem pública; credencial ausente dos demais serviços | RM1, RM2, RM3, RM4, RM5, RM6 | P4m | banco, Docker, navegador |
| CA-34 | Em todas as páginas e estados, aplicar o [roteiro de acessibilidade e movimento](#roteiro-de-acessibilidade-e-movimento) nos dois temas e idiomas. Conferir a composição alpina desde a fatia que entrega cada superfície e a primeira ação na hidratação da ilha | RA1, RA2, RA3, RA4, RA5, RA6, RA7 | Controles e cada fatia com página | DOM, navegador |
| CA-35 | RF1 e RF2 conforme seção 7 desde cada entrega, incluindo build estático em RF1. Medir também com a composição alpina presente. Relatório com ausências na real e todas as amostras. Página de erro rápida ou `200` sem o conteúdo esperado reprova. Exigir H1 e corpo por origem em [Sobre e Experiência](#evidência-do-corpo-de-sobre-e-experiência) e em [Projetos, Contato e Home](#evidência-de-projetos-contato-e-home) | RF1, RF2, RG6, RG7 | P4r, cada fatia com página, P4o | Node, navegador |
| CA-36 | Nos dois slots, lista e detalhe: sem linha, `closed`, `restored`, `publication_pending`, outro cluster ou OID: `409`; ilegível: `503`. Exercitar a [leitura durante a pendência](#limites-de-ca-39). P4n prepara rascunho; recusar `term` fora do preparo inicial, `publish` e `withdraw` sem proteção, inclusive após rollback. Primeira abertura só com prova inédita externa; reuso, linha sumida, conflito ou código vencido recusam. `merge` exige conferência mesmo com backup antigo sem linha ou no mesmo banco. Cópia física aberta, IDs iguais: `close --restored`, depois `close` comum, ainda `restored`; `open` sem conferência ou com opção indevida falha. `close` e `export` sem `owner`. Pausar `term`, `open`, `publish` ou `remove`: `close` termina em até 10 s e invalida `open`; após a trava de linha, fecha em seguida | RD8, RD9 | P4g, P4n, P4p, P4m | banco, Docker |
| CA-37 | Sockets falsos: ausente, recusado, cortado, resposta inválida, `503` e travado levam ao outro slot; `409` e `404` do detalhe não. Entrega antes e depois dos 2 s, sem reiniciar prazo: até 5 s pode atender o próximo visitante; depois descartar. Cache: prazo desde o início, renovação antecipada, 8 MiB com artigos no tamanho máximo, pausa de 2 s após falha e compartilhamento de buscas simultâneas | RN9, RB8, RD6 | P4q | Node |
| CA-38 | `SIGTERM` com os dois pools presos e uma lista em montagem: saída `0` em até 4 s, sem erro não tratado | RD10 | P4g | banco |
| CA-39 | 300 artigos: listas gerais completas em cache, slug desconhecido sem busca direta. Com 301 por fixture: `complete: false` até o chamador, inclusive em cache e renovação, evento e o mais antigo acessível. Cruzar listas completas, incompletas, lentas e indisponíveis: artigo local `200`; repetir slug ausente em paralelo e antes dos 10 s dá no máximo uma busca direta por idioma em cache frio, sem expulsão. Conferir pausa após falha, limite simultâneo, cancelamento na página seguinte, duas conexões livres e os [limites e a fotografia do canal](#limites-de-ca-39) | RB3, RB8, RB9, RB9b, RB11, RD5, RD8, RD9, RN9, RX4 | P4g, P4q, P4j, P4k, P4n, P4p | Node, banco |
| CA-40 | Imagem de teste recusada em `production`, descritor, manifesto, OCI e Vercel; real sem marca nem texto fictício. Estender o [isolamento das origens](#controles-de-projetos-contato-e-home) aos novos campos. Comparar estados equivalentes, inclusive [variantes estáticas](#variantes-de-ca-06-ca-19-e-ca-40), e medir formulário exclusivo separadamente. Omitir estado comum ou alterar, acrescentar ou remover script nele reprova. `ci` exige o job de medição e recusa resultado ausente, pulado, cancelado ou falho, sem dispensar o inventário e as provas do #41 | RG8, RF1, RF2 | P4r, P4c, P4d, P4i, P4l | Node, Docker, navegador |
| CA-41 | RF3 com 300 artigos por idioma no digest real e 20 termos distintos por artigo. Medir a frio o custo integral do filtro combinado, da aquisição e política à resolução dos dois catálogos, paginação, commit e serialização; separar tempo da API, leitura pelo cliente e bytes no fio. Conferir prontidão a cada reinício, resposta e amostras; Home com artigos desde a P4k | RF3, RD5 | P4g, P4q, P4j, P4k, P4o | banco, Docker |
| CA-42 | JSON-LD válido nos dois idiomas: `WebSite` na Home, `Person` em Sobre, `BlogPosting` no artigo com datas e idioma. Omitir campos ausentes, inclusive autoria não informada. `Person` tem só o nome, sem imagem, e Experiência não tem JSON-LD ([ampliação](#ampliação-para-sobre-e-experiência)). Conferir imagem social conforme RX1 e, fora de `Person`, imagem no JSON quando disponível. Mesma chave, descrições distintas; ausência em um idioma não herda a outra. Na P4m, conferir o par da revisão publicada, recusar par inválido na leitura e provar que o canal não entrega `metadata` genérico | RX1, RX5 | P4a, P4b, P4d, P4g, P4j, P4k, P4m | Node, banco, Docker, navegador |
| CA-43 | Pausar `open` antes da transação final e no bucket: revogar termina antes de soltar a espera; mesmo com novo `owner`, a confirmação falha e o canal fica fechado. Inverter: com a concessão já travada, a escrita confirma antes da revogação, sem deadlock. Repetir nas etapas de publicação e mídia. Para cada `PUT` (imagem e marca) e `DELETE`, testar as duas ordens e as falhas abaixo | RD11 | P4n, P4p, P4m | Node, banco, Docker |
| CA-44 | Conferir paridade dos inventários e montagens reais por job e comando. Recusar job omitido ou extra, gate ausente, arquivo extra, link, entrada gravável, troca de UID e montagem de `$WORK`; o job não lê outros arquivos da restauração. Na P4m, provar exclusão entre os dois jobs e recusar trava ausente, trocada ou gravável | RD7 | P4n, P4p, P4m | Node, Docker |
| CA-45 | T41 no Compose anterior e com slot promovido pela CLI, outro drenando, órfão e reinício. Disputar manutenção com CLI, timers e jobs; simular inspeção falha, queda e reboot. Sem prova, nenhuma exportação final. Com prova, testar as [duas ordens da retirada](#ciclos-de-ca-28-e-ca-46). Tentar confirmar eliminação nos dois slots após o lote e até o isolamento: nada confirma, o worker não volta e nenhuma mensagem eliminada reaparece. Conferir cobertura, backup final e restauração. Mesmo com origem perdida desde o início e sem exportação, barrar partida e exigir saída de job de mídia sem sessão; despachos anteriores seguem CA-47 | RD4, RD9, RD11 | P4p, P4m | banco, Docker |
| CA-46 | Interromper abandono antes e depois de `leave_host`, na subida da origem e após limpar o bloqueio. Com origem que não sobe, encadear A → B → C, queda antes e depois de cada transferência e novo abandono. Reconciliar o ID efetivo sem intervalo livre, recusar roteiro antigo, bloqueio alheio e identidade trocada. Exercitar [perda da VPS e fronteira de `$DONE`](#ciclos-de-ca-28-e-ca-46) em T31/T41 e as duas topologias de CA-45 na parada | RD9 | P4p | Node, banco, Docker |
| CA-47 | Recusar remoção de foto e imagem social `site/` antes de despachar. Reter `DELETE` após despacho, perder a sessão, restaurar backup anterior. Mesmo com `HEAD` positivo, `publish` e `open` recusam a referência e `review` aponta a pendência. Soltar `DELETE`: falta listada, abertura permitida, republicação recusada. Reter o `PUT` da marca: queda, revogação, conflito, erro e timeout; sem prova não há `DELETE`. Após leitura negativa, concluir o `PUT` antes e depois do commit de `publish` ou `open`: na retomada revalidar uso, zero `DELETE` com referência viva só no corpo ou só na imagem social. Repetir sem uso e com nova autorização não reutiliza a chave | RM3, RM6 | P4m | banco, Docker |
| CA-48 | **Textos de SEO por origem.** Leitor: aceitar os dois idiomas sem alterar o texto, inclusive com aspas, HTML e `</script>`; recusar cada caso da [validação](#textos-de-seo-por-origem), inclusive caractere que o HTML não preserva, com texto hostil e sem eco, `cause` ou caminho do sistema. Na ativação da Home: H1, título, descrição, Open Graph, Twitter, `WebSite` e rodapé iguais aos de antes da migração; 404 igual. Origem, **nos dois sentidos**: numa cópia com os dois lados inventados e sentinelas próprias por origem, idioma e campo, cada build só tem as suas, e onde são esperadas. Nas imagens da CI, a real não tem nada da massa de teste e a de teste não tem nada do site, em HTML, JSON-LD, scripts, CSS e camadas finais. Os arquivos do site nunca recebem sentinela. Recusar arquivo trocado, misto, alterado depois da conferência ou não consumido, contexto ausente ou vazio, hash ausente no real e presente no de teste. Real → teste → real na mesma cópia restaura os bytes. Trocar um texto muda só o destino dele. Build: a procedência reprova a origem errada mesmo com textos iguais. Medições, sem pacotes instalados: cada superfície com o esperado da sua origem e idioma; amostra trocada reprova quando os textos diferem, com sentinelas distintas; o mesmo texto nas duas origens é aceito (controle positivo). Esta prova, só com `home`, precede a ampliação; depois, repeti-la com os [campos de Sobre e Experiência](#controles-de-sobre-e-experiência) e em cada [etapa de Projetos, Contato e Home](#controles-de-projetos-contato-e-home), inclusive com a reserva inativa de RG7 | RG6, RG7, RG8, RX1, RX5 | P4b, P4c, P4d | Node, Docker, navegador |

### Visibilidade de CA-12

Com processos no ar, medir cada operação de RB8 desde a consolidação e a liberação local: até 10 s para requisição nova e até 70 s com os 60 s de cache HTTP. Repetir a frio e com cache quente, inclusive renovação em curso, sem reiniciar nem limpar caches. A P4n usa fixtures isoladas; a P4p repete com os comandos protegidos.

Em termo compartilhado, corrigir só nome, só slug e ambos em `pt-BR`. Conferir os artigos afetados, a lista geral e os filtros pelos slugs anterior e atual, inclusive resultado vazio previamente guardado. Só mudar nome preserva a seleção; mudar slug transfere os resultados para o novo e deixa o antigo vazio sem outro ocupante. Revisões, datas, posição e versão inglesa permanecem intactas.

### Variantes de CA-06, CA-19 e CA-40

- P4i: inspecionar a saída e a imagem. Sem JS, pedir as rotas públicas nos dois idiomas, inclusive página inexistente; conferir HTML, status e cabeçalhos. Pedir também os nomes internos de ambas as variantes, caminhos de arquivo, aliases e formas codificadas por `GET` e `HEAD`, diretamente ao wrapper e pela borda. Nenhuma versão privada acessível, nem a inativa pela resolução estática.
- P4l: com conteúdo fixo, aviso completo só em um idioma e nenhum canal, reiniciar o **mesmo digest** com chave ausente, `false`, `true` e novamente `false`. Só em `true` existe Contato e só naquele idioma. Conferir sem JS as duas URLs públicas de Contato, menus estáticos e dinâmicos, Home, alternador, `hreflang`, sitemap e acessos internos em cada estado. Repetir com canais no idioma sem aviso, mantendo o digest dessa fixture em toda a sequência. Não trocar conteúdo em execução.
- Comparar os scripts de cada estado comum nas duas imagens, inclusive páginas com e sem link de Contato, conforme a [prova por estado](#imagem-real-e-imagem-de-teste). A fixture assimétrica não substitui as medições bilíngues de RF1 e RF2.

### Limites de CA-39

- **Leitura durante a pendência (CA-28/36/39):** em cada slot, pausar um detalhe frio logo após ler o canal aberto, antes da resolução do slug. Confirmar no banco `publish` ou `term` e derrubar a sessão do operador antes da consolidação externa. Soltar a leitura: só a fotografia anterior completa ou recusa, sem dado novo no canal ou cache. Repetir para alteração de artigo, termo compartilhado e publicação da tradução que muda `alternates`. Incluir slug antes ausente: só a fotografia anterior pode justificar o `404` nessa corrida.
- Enquanto `publication_pending`, nova consulta ao canal de lista ou detalhe, mesmo para slug inexistente, dá `409` sem cache nem negativa. Após reconciliar o recibo, consolidar e liberar, consultar a frio e conferir a nova versão; entradas anteriores válidas expiram conforme RN9 e RB8. P4g prova a fotografia com fixture, P4p repete a corrida protegida. Injetar também falha de política, timeout e perda da conexão do detalhe: `503`, sem cache, com recuperação de CA-29.
- Com 300 artigos e 20 tags exclusivas por artigo (UUID, nome e slug ASCII de 200 bytes), demonstrar que `{ items }` do catálogo excederia 2 MiB. Resolver o último termo e um ausente; repetir nos limites de 32 tags e 8 categorias. Nenhum catálogo no fio. Trocar localização, publicar e retirar entre resolução e leitura e entre páginas: fotografia coerente ou falha, sem mistura, omissões ou duplicatas.
- P4g: observar a mesma conexão, transação e fotografia desde a leitura do canal até a decisão sobre o último artigo, inclusive em todas as consultas à política. Concorrer na criação da primeira linha de `policy_versions` e no avanço da versão antes e depois de `FOR SHARE`. Exigir resultado autorizado coerente ou falha integral; não contornar o bloqueio ou repetir só uma página. Somar consultas de menos de 1 s até esgotar o prazo total. Conferir rollback ou descarte, ausência de transação ociosa e recuperação de CA-29.
- P4g/P4q: com duas montagens retidas, servir detalhe direto em paralelo. Após conflito, queda ou timeout sem recuperação pelo outro slot, não armazenar resposta nem negativa; confirmar a busca direta de RB11. No controle, recuperar por uma resposta independente inteira dentro do saldo da página. Medir o custo frio em CA-41, sem inferir desempenho pelos bytes.
- Medir resumos, envelope e detalhe nos máximos, com slug de 200 caracteres, UTF-8 multibyte, aspas, barras e controles escapados; comparar após decodificar. Injetar truncamento inclusive com `complete: false`, contagem falsa, excesso de bytes, codificação inválida, falha de `listTerms` e ausência de `complete`. Nenhuma tentativa inválida substitui uma entrada válida ou estende seu prazo.
- P4k/P4n: contrastar uma fixture legada com `U+0001` no resumo, transportada sem alteração, com a recusa editorial de CA-16. Confirmar com parser real o isolamento de CA-17, inclusive após cache e renovação. Escapes JSON ou Base64 válidos não tornam o caractere válido para XML.

### Ciclos de CA-28 e CA-46

- **CA-28/45:** após backup, pausar `withdraw` já com a linha travada e revalidada, iniciar a barreira e confirmar a retirada: captura sem artigo e com veto. Inverter, pausando antes da revalidação e deixando a barreira mudar a versão: aborto comprovado, captura com artigo e sem veto dessa tentativa. Derrubar a sessão antes da consolidação em ambas as ordens. Conferir recibo do commit ou prova de aborto no banco ativo; na dúvida, manter o veto. Nenhum outro escritor.
- A publica X, Y e Z, faz backup, retira X e corrige Y só em `pt-BR`. A → B conclui `$DONE` sem `open`. B → C e novo ciclo, restaurando backups de A e de B: X continua proibido; Y antigo exige retirada ou aceite individual só em `pt-BR`. Repetir retirando Z em B, inclusive antes de perder B. `publish` recusado até conferir. Após `open`, republicar X com nova revisão aprovada conforme CA-12/32 e restaurar novo backup: mesmo ID, idioma, slug e GUID, novo período e posição só nesse idioma. Apenas em fixture negativa de restauração, alterar as datas mantendo a revisão: `open` recusa mesmo com `--accept`.
- A publica dois artigos com termo comum nos dois idiomas. Após o backup, corrigir só nome, só slug e ambos em `pt-BR`, mantendo ID, revisões e datas. Em B e em C sem `open` em B, detectar o valor antigo em todos os artigos e filtros. Repetir trocando ID com texto igual, tipo, ordem, localização ausente de cada lado e ocupante do slug. Conferir também equivalentes. Inglês intacto; nenhuma exposição do valor vetado no canal ou na web.
- Oferecer revisão anterior com termo vetado: `--accept` falha. Retirar apenas um dos afetados não basta. Retirar todos, abrir e tentar republicar ou recriar o termo por outro ID: recusar a projeção vetada. Repetir com referências herdadas distintas e perda declarada. No controle, corrigir o termo e provar publicação segura, sem mudar datas de artigos não retirados.
- Restaurar dois slugs trocados e um ocupado por termo sem publicação. Ensaiar conflito direto sem efeito, reparo com slug livre temporário, queda entre passos e nova conferência. Exigir que a correção complete e `open` passe só com os pares esperados, sem valor temporário visível. Alterar um termo entre simulação e confirmação: código vencido. Falha no segundo idioma desfaz o primeiro. Repetir com revogação, rollback de imagem, perda e abandono durante a sucessão.
- Em cada operação protegida, interromper cliente, sessão e controlador antes e depois da reserva, da escrita e releitura do pacote, do avanço e releitura da autoridade, da confirmação, do commit com recibo, da consolidação externa e da liberação local. Repetir perdendo o banco. Provar ausência de efeito sem intenção confirmada, suspensão de leitura sem consolidação, veto na dúvida e retomada idempotente. Disputar duas sessões com a captura, repetir confirmação antiga e tentar despacho tardio. Abandonar com e sem transferência; limpar `$WORK` só quando permitido. Nenhum aceite implícito, veto perdido ou geração dupla.
- Perder a origem após prova final válida, antes dela com e sem prova herdada e em ciclo já marcado por perda. Recusar declaração indevida. Simular prova esperada ilegível, ausente, truncada, antiga e trocada: canal fechado, demais serviços recuperáveis após os gates. Distinguir falha na exportação obrigatória com origem acessível, que impede a troca. Repetir com backup anterior à linha e confirmar que `close` não habilita inicialização.

**Custódia e continuidade (T31/T41):**

- Separar equipamento, autoridade e VPS no ensaio. Com dados sintéticos, exercer o cliente e o controlador no mesmo digest de release do ensaio. Conferir identidade SSH, negação de execução direta sem plano, arquivos montados e ausência de segredos e conteúdo privado em argumentos, saídas públicas, logs e evidências.
- T31: após A → B, ainda sem `open`, retirar também Z em B. Destruir a VPS de B, inclusive volumes, registro local e `$WORK`. Restaurar C em host limpo com backup de A e, em outra rodada, de B. Sem acesso a A ou B, recuperar pela ponta externa a referência de A, os vetos a X e Z, a correção de Y e os termos corrigidos. Confirmar reparo, conferência e abertura segura; repetir com retirada ainda incerta.
- Recusar pacote ausente, trocado, truncado, atrasado, de outra instalação ou ambiente e versão adiante da ponta. Apresentar **pacote e inventário antigos que concordam** com a fonte atual acessível e depois inacessível ou potencialmente revertida. Recusar também `--origin-lost` e falso provisionamento inicial. Restaurar acesso à autoridade real e repetir sem perder uma restrição.
- T41: desconectar o equipamento antes e depois de gravar `$DONE`, durante abandono e transferência. Reconciliar a intenção com prova local válida, sem acesso a `$OLD` depois da troca. Repetir destruindo o host em cada janela: só novo ciclo, nunca inferir o resultado. Sem equipamento, provar `close`, revogação, canal bloqueado e recuperação dos demais serviços. Falhar a exportação final de eliminações da origem legível **impede a troca**, mesmo nesse cenário.
- Manter os controles e as medições separados da 004: T31 em host limpo e T41 com parada. Verificar idade do backup contra o RPO de 24 h; nenhuma janela do RPO autoriza perder veto. Cronometrar também transferência, validação, reconciliação e conferência. Exigir fases medidas (incluindo a parada quando aplicável) mais TTL autoritativo efetivo integral dentro do RTO de 4 h nos ensaios completos. Nos casos negativos, registrar tempo de retomada dos demais serviços e indisponibilidade do blog separadamente; bloqueio seguro não conta como recuperação integral.

**Fronteira de CA-46:**

- Antes da troca, retomar `release` com configuração já em `$NEW`: exigir isolamento sem `before_switch`. Recusar `$OLD` sem isolamento ou ausente com `LOST=no`. R2 indisponível não autoriza declarar perda. Após declarar `LOST=yes`, fazer `$OLD` voltar ou falhar a inspeção: nem troca nem abandono, sem ligar ou apagar a origem. Com ausência comprovada e demais garantias satisfeitas, permitir a troca.
- Cair logo após `$DONE` e durante a subida. Simular desaparecimento e retorno de `$OLD`; impedir qualquer consulta a ele por `release`. Mesmo após reboot, só `$NEW` próprio e verificado recebe escritas. Trocar ciclo, volume ou prova de `verify` impede a retomada. Recusar abandono e declaração de perda; conferir canal fechado, evidência da ausência antes do registro e descarte pendente se já registrada a origem.

**Ordens de CA-43:** contar entregas no transporte local por etapa, com resposta retida.

- Pausar após o commit da intenção, antes do `flock`. Revogar e só então soltar: zero entregas, mesmo com outra concessão. Expiração ou falha da auditoria também impede a entrega.
- Entregar primeiro: a revogação termina com a resposta ainda retida. Só a chamada entregue pode concluir depois; nem próximo despacho nem registro da imagem. Injetar redirecionamento, erro e timeout: nenhum reenvio.
- Pausar entre a última leitura e a entrega e derrubar a sessão no servidor. Mesmo sem notificação ao job, a revogação não confirma dentro da seção. Com perda detectada ou prazo de validade vencido antes de entregar, zero chamadas. Falha do commit após entrega: intenção preservada, efeito incerto informado e nenhuma continuação.

### Roteiro de acessibilidade e movimento

- **CA-34:** axe, teclado, foco não encoberto, alvos e contraste medidos no navegador em celular, tablet e desktop. Incluir 320 px, textos longos e ausência de rolagem horizontal da página. Registrar no PR o roteiro humano de leitor de tela e zoom de 200%.
- **CA-02 e CA-34:** percorrer com Tab e Shift+Tab o salto, o link de idioma, o `switch` e os links variáveis. Conferir nomes, estados e RG3 com menus assimétricos. Conferir chip e `switch` à direita em todas as larguras, a altura dos trilhos e alvos de 44 px sem sobreposição. Sem JS, conferir o segundo foco, a saída e o aviso, o tema do sistema e a ausência do controle de tema.
- **CA-34, regressão do #44:** no DOM, disparar a primeira tecla na mesma tarefa de `hydrateRoot`. No navegador, reter a ilha, focar por teclado, liberar e confirmar a hidratação sem perder o foco. Nos dois casos, testar Espaço e Enter separadamente no `switch`: a primeira tecla executa a ação exatamente uma vez, sem abrir menu nem mover o foco.
- **Tema:** com um toque, passar do modo automático ao tema oposto, salvo; com outro, voltar ao sistema, sem nada salvo. Conferir tema e `color-scheme` antes de hidratar, após recarga e nas trocas do sistema com e sem escolha salva. Repetir com `light`, `dark` e `system` já gravados, com preferência ausente ou inválida e com leitura, gravação e remoção bloqueadas, inclusive ao voltar do cache de navegação.
- **RA7:** conferir as [cenas por página e tema](#identidade-visual-e-controles), ausência de marcos e de animação, leitura sem sobreposição e IDs sem colisão. Em Contato, conferir a cena de borda a borda sobre o rodapé, abaixo dos canais, e o destaque com 1, 2 e 3 canais. Sem JS, preservar composição e navegação. Sem decoração, preservar todas as informações e ações. Incluir as páginas com arte nas medições de CA-35.

### Controles de Sobre e Experiência

Aprovados para implementação com a [ampliação](#ampliação-para-sobre-e-experiência). Exercitar com dados inventados; precedem o cadastro de qualquer texto real.

1. **Matriz independente (CA-35):** exigir explicitamente `home`, `about` e `experience` nos dois idiomas na massa de teste e as duas Homes na real, sem deduzir as entregas dos mapas nem das expectativas. Conferir nos dois sentidos mapas contra mínimos e caminhos, e expectativas e HTML contra mapas.
   - O teste tem lista própria dos seis caminhos e estados, sem derivá-la da produção. Retirar rota ou idioma dos dois mapas, inclusive apagando junto a expectativa e reduzindo o conjunto explícito, precisa fazê-lo falhar.
   - Com o conjunto íntegro, o plano recusa perda nos dois lados, massa de teste reduzida mesmo com hashes refeitos, rota extra e omissão só na real quando o mínimo existe. Só a falta legítima na real gera as duas ausências motivadas, no estático e na imagem.
2. **Cópias inventadas (CA-03, CA-09):** sem conteúdo, só inglês, só português, cruzadas e pares; as quatro células da [tabela](#ampliação-para-sobre-e-experiência) por origem, inclusive na retirada da última versão.
   - Em cada origem, remover ora `en`, ora `pt-BR` de `profile` e de `text`, também em item que não é o primeiro e com outro item local válido. Contrastar com `null` explícito, antes da exigência de matriz completa.
   - Recusar biografia isolada, opcional malformado, chave repetida literal ou por escape, chave extra em `person` e nomes diferentes. Provar o escape de `</script>`.
   - Conferir `200` e `404`, `pages.json` privado, sitemap, canonical, `hreflang` recíproco, `x-default` só com inglês e saída para a outra Home, com aviso só em página publicada sem par. Substituir o helper `addAboutPage` pelas páginas reais.
3. **CA-48 ampliado:** sentinelas por origem, idioma e campo, com o nome comum por origem. Trocar um texto, misturar, trocar depois da conferência, não consumir e repetir real → teste → real. Provar destino e ausência cruzada em HTML, JSON-LD, assets e camadas finais. Preservar Home, 404 e scripts iguais. Textos iguais passam na comparação; procedência errada continua reprovando.
4. **RF1 e RF2:** com o H1 correto, retirar, duplicar, inverter no DOM, esconder a folha ou um ancestral, abreviar e trocar idioma, origem, rótulo, atributo ou limite entre itens. Incluir espaços, NBSP, separadores dentro de valores, links homônimos, opcionais, empates e período aberto. Adulterar só o traço, os espaços ou o texto de "atual", com os `time` intactos. Rejulgar sem pacotes com partes trocadas ou removidas e hashes refeitos.
5. **Navegador (CA-02, CA-09, CA-34):** texto sem recorte nem sobreposição, ordem visual, `prose` na medida de RS1, 648 px (`40.5rem`), 320 px e zoom de 200%. Com origem de mídia simulada, conferir foto, espaço reservado e falha de carga; `object-cover` na foto não é texto cortado.
   - **IDs do layout:** só em Experiência, o `main` usa `layout_main` e o aviso de tradução, `layout_language_warning`, fora da gramática dos IDs de item. O link de salto e a descrição do alternador mudam junto. As outras páginas mantêm `#main`.
   - Com itens de ID `main` e `language-warning`, com e sem JS e nos dois idiomas, provar IDs únicos, fragmentos que levam aos artigos, foco do salto em `main` e alternador no mesmo ordinal. `aria-describedby` aponta só para o aviso quando não há par e não existe quando há.

**Carga da CI:** com `k` versões reais novas, de 0 a 4, as visitas são `30 + 6k` em RF1, `16 + 2k` em RF2 e `28 + 5k` no RUM, com `8 − 2k` ausências. Com as quatro, o total é 54, 24 e 48, o triplo da base de 18, 8 e 16; isso não prevê o tempo.

| Parte, com as quatro versões reais | RF1 | RF2 | RUM |
| --- | ---: | ---: | ---: |
| Build estático | 18 | 0 | 12 |
| Imagem real | 18 | 12 | 18 |
| Imagem de teste | 18 | 12 | 18 |

Conferir no SHA a duração e a folga dos jobs inteiros, com builds, E2E e transferência, nos limites vigentes do workflow. Sem margem comprovada, registrar o risco. Estouro reprova: não reduzir a matriz, repetir amostra nem mudar o prazo implicitamente.

### Controles de Projetos, Contato e Home

Estender os [controles da P4b](#controles-de-sobre-e-experiência) com dados inventados, nos dois idiomas e nas duas origens. Manter as provas anteriores, ajustando a expectativa da Home na P4d.

1. **Disponibilidade e SEO (CA-35, CA-48).** A lista independente de teste passa de seis caminhos para oito com `projects` e dez com `contact`. Na real, exigir as duas Homes e cada versão com o mínimo local. Conferir mínimos, mapas, caminhos, expectativas e HTML nos dois sentidos; remover uma versão de todos os resultados juntos deve reprovar. Exercitar as quatro combinações de conteúdo e bloco de SEO em cópias, inclusive ao retirar o último item ou canal. Só ausência legítima na real justifica ausência nas duas superfícies que a usam.
2. **Projetos (CA-10).** Com links do mesmo tipo em projetos diferentes, variar o rótulo em uma única versão e conferir a precedência por projeto, idioma e tipo. Recusar rótulo sem URL correspondente, em branco ou de chave desconhecida. Conferir ordem e quantidade antes, durante e depois do filtro, anúncio e destino do aviso de RP4. Nos dois idiomas, testar as sete colisões e um ID comum diferente do `slug`. Exigir o mesmo fragmento na lista e na Home, IDs únicos, salto por `#main` e controles operáveis, sem recusar o projeto.
3. **Home (CA-08).** Testar 0, 1, 3 e 4 elegíveis, intercalando antes do corte versões ausentes, projetos sem destaque e experiências mais recentes sem vínculo. Conferir empates de RE1, dois resumos iguais com destinos distintos, rótulo em um só idioma e navegação até o artigo correto. Recusar rótulo em branco; retirar o vínculo conserva o histórico e não promove item sem vínculo. Sem perfil, provar tanto a Home só com H1 quanto a que mantém outras seções.
4. **Contato (CA-19).** Com canais, recusar texto ausente, parcial ou em branco mesmo com o par completo no outro idioma. Com lista vazia ou `null`, não emprestar canais. Conferir ordem, rótulos e endereços nas duas superfícies, CTA local apenas na Home, texto longo de Contato só na rota e nenhum formulário. A direção visual é verificada em CA-34 conforme RA7.
5. **Origem e consumo (CA-40, CA-48).** Repetir a prova bidirecional para cada bloco e campo novo, incluindo os arquivos de conteúdo que alimentam o H1 e o corpo. Com perfil, alterar só a reserva válida não muda o HTML; retirá-la, invalidá-la ou trocar o arquivo após a conferência reprova. Retirar o perfil revela a reserva local; mudar só `headline` altera o H1, não o SEO. Conferir também os casos cruzados entre idiomas e origens.
6. **Negativas da v13 (CA-35).** Em RF1 e RF2, manter o H1 certo e omitir, ocultar, duplicar, inverter ou trocar entre itens uma folha, um link, seu destino ou só a âncora. Na lista e na Home, trocar só os IDs de dois `article` e, em outro caso, inverter cartões inteiros com IDs distintos e conteúdo visível e links idênticos. Alterar isoladamente tipo, presença ou posição do selo, contagem, rótulo ou seleção visível do filtro, ocultar o `select` ou retirar sua caixa, alterar o endereço com `href` intacto e vice-versa. Inverter link e resumo. Trocar apenas o H1, substituir o corpo por `HEADING_ONLY` indevido, mudar idioma ou origem e rejulgar partes trocadas ou ausentes mesmo com hashes refeitos. Cada mutação deve reprovar sem eco. Como controle, aceitar o `select` visível e fechado com a seleção correta mesmo sem caixa própria da `option`; alterar apenas uma opção não exibida não muda a prova do corpo. A comparação aceita textos coincidentes; ela não substitui a procedência do build.

### Primeiros testes a falhar

- **P4a:** em `routes.test.ts`, "omits the Portuguese alternate when a page exists only in English". O registro atual sempre emite os dois idiomas; comprovar a divergência por asserção antes de migrar os consumidores.
- **P4e:** em `apps/rum-gateway/src/rum/contract.test.ts`, um evento válido com `blog_post_pt_br` deve passar. Hoje a lista fechada só admite Home e 404. Manter a recusa de um caminho bruto no mesmo campo.

## 9. Plano em fatias

Cada fatia é um PR com testes, guias e changeset próprios, e mantém verde o build da Vercel. A coluna **Fatia** da matriz diz quem entrega cada verificação. "Produção" diz quando o visitante percebe a mudança.

| Fatia | Entrega | Depende de | Arquivos principais | Produção |
| --- | --- | --- | --- | --- |
| **P4a** Rotas e conteúdo | Registro, equivalentes, navegação, schemas, arquivos vazios; lista de páginas gerada no build | — | `apps/web/src/{i18n,content,components,layouts,server}`, `apps/web/content` | Sem mudança visível |
| **P4r** Imagem de teste | Conteúdo fictício, segunda imagem, barreiras, job próprio da CI e Lighthouse nela | P4a | `apps/web/test/content`, `docker`, `.github/workflows/ci.yml`, `scripts/release-*` | Nunca vai ao ar |
| **P4b** Sobre e Experiência | [Textos de SEO por origem](#textos-de-seo-por-origem), antes das páginas; depois de CA-48, [ampliação](#ampliação-para-sobre-e-experiência), RS e RE | P4r | `apps/web/{seo,test/seo}`, `apps/web/src/{pages,features/profile,site}`, `apps/web/measure`, `docker`, `scripts/{release,measurement}*` | Conteúdo aprovado das quatro rotas já público na vitrine; sem troca de HTML em produção |
| **P4c** Projetos | RP, rótulos locais, SEO `projects` e prova v13 da lista | P4r; integração após a ampliação da P4b | `apps/web/{content,seo,test,measure,src}` | Vitrine até a P4d, sem troca de HTML em produção |
| **P4d** Home e Contato estáticos | RG7, RH1, abertura alpina, vínculos dos resumos, texto e canais de Contato, SEO `contact`, prova v13 e [transição da Vercel](#transição-da-vercel-na-p4d), em [dois PRs](#dois-prs-da-p4d) | P4b, P4c | `apps/web/{content,seo,test,measure,src}`, `vercel.json`, `showcase/` | No segundo PR, os dez HTML passam juntos para Astro |
| **P4e** Rotas de RUM no gateway | Lista fechada ampliada | — | `apps/rum-gateway/src/rum` | Depois do corte |
| **P4f** Scriptum no banco | Schema, migração, privilégios dos papéis atuais, prontidão da API, backup e restauração | PR #36 | `packages/{db,operations}`, `apps/api/src/health` | Depois do corte |
| **P4g** Leitura editorial | Política, registro de blocos, canal opcional na API, trava com privilégios de API e backup, fotografia única por lista ou detalhe desde a leitura do canal, limites, recuperação do pool, encerramento e medição da lista | P4f | `packages/{content,access,db}`, `apps/api` | Canal desligado |
| **P4h** Canal na infraestrutura | Diretório, ACL, Compose, validador, ambientes da CI e as duas variáveis no mesmo PR; ordem de promoção | P4g; ativação sujeita à seção 5 | `infra/{compose,tmpfiles.d,deploy}`, `scripts/release-e2e*`, configuração de `apps/{api,web}` | Depois do corte |
| **P4q** Cliente do canal | Cliente, troca de slot no prazo, integridade, cache com `complete`, pausa e medição a frio, sem nenhuma rota | P4g | `apps/web/src/server/content` | Sem mudança visível |
| **P4i** Web sob demanda | Converter Home e Contato da P4d só no Node, seleção privada de variantes estáticas, `build-info`, cabeçalhos, RUM | P4d, P4r, P4e, P4h, P4q | `apps/web/src/{server,site,rum}`, `astro.config.ts`, `docker` | Depois do corte |
| **P4j** Blog | Lista, busca, filtros, artigo, estados, medição de tempo e memória | P4i | `apps/web/src/features/blog` | Depois da P4p |
| **P4k** Descoberta | Feed e sitemap de artigos com XML válido e isolamento de legado, JSON-LD, artigos na Home | P4j, P4d | `apps/web/src/{server,components,features}` | Depois da P4p |
| **P4l** Formulário | Tela, chave, estados, aviso e disponibilidade única por idioma com `CONTACT_FORM_ENABLED` | P4d, P4i | `apps/web/src/{features/contact,server}`, `packages/contact`, `infra/compose` | Depois do corte e de D3 |
| **P4n** Comando editorial | `content-post`, republicação com nova revisão aprovada em fixture, validação XML, cliente e controlador para prova externa de instalação inédita no preparo de termos, login `portfolio_editor`, job, trava e consulta do bloqueio, revalidação e revogação; senha nova em `config/` e no roteiro | P4h | `packages/{content,db,operations}`, `infra/compose`, guia de infraestrutura | Após o corte, só preparo e consulta |
| **P4p** Abertura do canal | Cliente e controlador, `content-channel`, proteção de `term`, `publish` e `withdraw`, republicação com nova revisão aprovada, leitura concorrente de lista e detalhe, pacote externo e autoridade de atualidade, barreira, vetos de artigos e termos, `merge`, `verify`, retomada, abandono e ensaios T31/T41 | P4k, P4n, manutenção integrada da P3 e custódia comprovada para ativação | `packages/{content,operations}`, `infra/compose`, roteiro e ensaio pesado | Permite abrir o blog após o corte autorizado |
| **P4m** Mídia | `MediaStorage`, bloco de imagem, imagem social do artigo, `content-media`, trava comum com `revoke-grant`, marca permanente e conferência na publicação e no restauro | P4j, P4n, P4p | `packages/{media,content,db}`, `apps/web/src/features/blog`, `infra/{env,compose}`, guia de infraestrutura | Após os pré-requisitos de D2 |
| **P4o** Fechamento | E2E completo, repetição das medições, roteiro humano, guias | Todas | `apps/web/e2e`, `scripts`, guias | — |

As naturezas de teste de cada fatia são as das linhas dela na matriz.

**Com a spec e o plano aprovados:** P4a e P4e podem começar em paralelo. A estrutura das páginas e os ensaios com dados fictícios independem da autorização dos textos reais. P4f aguarda a integração do PR #36; conferir o roteiro integrado antes de estendê-lo. O #41 já integra a base de P4r e P4h.

**Em paralelo:** (1) P4a → P4r → P4b e preparo isolado da P4c → integração da P4c → P4d; (2) P4f → P4g → P4h e P4q; (3) P4e. P4n pode começar após P4h. P4i espera a estrutura da P4d, inclusive Contato, e a conclusão de P4e, P4h e P4q. Depois de P4i, P4l e P4j podem avançar juntas.

**Canal aberto só em teste:** da P4i à P4k ainda não existe comando de abertura. Uma fixture em `packages/content/src/testing`, fora do pacote de produção, grava a trava. Ela recusa banco que não seja `portfolio_test_*` nem o do E2E, reconhecido por um comentário que só o harness grava.

**Compatibilidade:** o canal é opcional até a P4h. Da P4i até a abertura explícita do canal na P4p, o contêiner responde `503` no blog, sem link para ele. P4n permite preparar artigos antes da abertura.

**Dependência operacional:** antes do preparo real de termos, validar a procedência da instalação e a autoridade independente. Antes da ativação da P4p, comprovar também a gravação e a recuperação no equipamento do operador, o acesso administrativo verificado e os ensaios T31/T41 no digest candidato. A CI usa apenas material sintético em ambiente isolado. A P4m e a P4o repetem as provas com a projeção vigente.

**Dependência da P3:** desenvolvimento e ensaios isolados não exigem corte real. Integrar código não autoriza ativação. Entre a release candidata da P3 e o fim da contingência, só entra fatia da P4 com liberação da sessão principal, para não mudar o digest ensaiado. P4o confere a regra de [congelamento e reativação](#o-que-muda-com-o-corte).

### Entregas visuais e transição

1. **Vitrine.** As dez rotas da [exceção temporária](#exceção-temporária-na-vercel) podem receber arte e controles antes do SEO, em entrega independente. Começar em `scripts/showcase.test.mts` pela ausência do chip e do `switch`. Manter o script de tema fixo, independente do conteúdo. Aplicar a [exceção de alvo](#8-matriz-de-testes) só à prova adicional em Playwright: testar os dez HTML fictícios e o CSS servidos em isolamento (CA-02, CA-34 e RA7 no que se aplica).
2. **Astro, em paralelo.** Começar os controles compartilhados pela regressão do #44. Provar a composição em cada fatia: Sobre e Experiência na P4b, Projetos na P4c, Home e Contato na P4d. O SEO não depende da entrega visual. Preservar a prova nos dois sentidos da origem dos textos (CA-48), o inventário de ilhas e scripts (CA-40) e os limites de RF1 e RF2 (CA-35).
3. **P4d.** Em [dois PRs](#dois-prs-da-p4d): primeiro as páginas, depois a troca conjunta das dez versões para Astro, conforme a [transição da Vercel](#transição-da-vercel-na-p4d). Antes da troca, exigir aprovação e prova das cinco páginas reais nos dois idiomas. Conferir no navegador os links, o destino de cada fragmento inclusive após redirecionamento, os controles e a preferência salva. Se faltar uma prova, manter toda a vitrine. Na troca, retirar a sobreposição, seu comando, `showcase/` e a exceção. Em reversão, recuperar o conjunto inteiro.

**Testes na P4d.** No segundo PR, junto da troca, migrar para Astro a cobertura aplicável de `scripts/showcase.test.mts` e da prova adicional em Playwright, retirar os testes exclusivos da vitrine e a exceção de alvo e conciliar as guardas de configuração, build e testes. Tanto na troca quanto na reversão por PR sobre a `main` certificada, registrar em `removals` uma declaração nova e justificada por ocorrência da [identidade exata](../aicontext/testes.md#o-que-o-job-ci-garante) removida em relação à base, inclusive ao mudar de arquivo.

Em cada entrega visual, preservar conteúdo, URLs, 404, identificação de versão e regras de segurança, sem ampliar as exceções.

### Transição da Vercel na P4d

Integrar e validar em Astro as páginas da P4b e da P4c não altera os HTML de produção: a Vercel ainda serve ali as dez páginas provisórias. Nas versões de PR, a [lista de rotas](#rotas-em-astro-nas-versões-de-pr) mostra o que já estiver pronto. O segundo PR da P4d substitui o conjunto inteiro somente após a aprovação e as provas de Home, Sobre, Experiência, Projetos e Contato em `en` e `pt-BR`. A massa de teste não comprova a presença das dez rotas reais.

#### Dois PRs da P4d

- **Primeiro PR, as páginas:** Home e Contato em Astro, com conteúdo, SEO e provas. As rotas entram na lista das versões de PR, e produção continua com a vitrine completa.
- **Segundo PR, a troca:** só os passos abaixo, sem página nova. Assim, a reversão da troca não desfaz as páginas.

1. Na mesma entrega, retirar a sobreposição, a lista de rotas e o comando de `showcase/build.mjs` da configuração de build, regenerar `vercel.json`, remover `showcase/` e a exceção temporária. Conciliar as guardas da configuração, do build e dos testes, a exclusão em `.dockerignore` e a geração do sitemap pelo Astro.
2. Conferir na saída real candidata da Vercel as dez rotas registradas, com `200` direto, HTML do Astro e conteúdo aprovado no idioma. Conferir sitemap e índice, redirecionamentos legados e de barra final, canonical, equivalentes, `x-default`, títulos, descrições e indexação conforme o ambiente.
   - **Condição da troca:** antes de substituir o provisório, abrir no navegador todos os endereços efetivamente divulgados com `#id` e confirmar na candidata o mesmo fragmento e o mesmo cartão, inclusive após redirecionamento. A resposta HTTP sozinha não comprova o destino. Nenhuma âncora de projeto já divulgada colide com os sete [IDs fixos](#rotas-e-urls). Se a conferência revelar colisão inesperada, bloquear a migração até conciliá-la sem romper o link. Não fixar nomes nem contagem editorial no código.
3. Sem aprovação ou prova de alguma versão, manter o provisório inteiro em produção. Na publicação, respeitar o [congelamento do alias](#o-que-muda-com-o-corte) e repetir a conferência nas rotas públicas.

## 10. Riscos, alternativas e migração

### Riscos

| Risco | Tratamento |
| --- | --- |
| A Vercel passa a baixar o Scriptum do GitHub na P4f, embora a web estática não o use | Lockfile fixa a tag; conferir a prévia da Vercel antes do merge |
| O Scriptum abre transações direto no pool, e o Drizzle 0.45.4 perde a conexão se ela cair no `BEGIN` | Controlar aquisição e liberação no pool isolado, inclusive descarte em falha (CA-29); correção pedida à biblioteca |
| Realce de código e React no servidor não cabem em 128 MiB | Medir na P4j; reduzir idiomas antes de pedir mais memória |
| Rota sob demanda exige React na imagem, hoje só dependência de desenvolvimento | Teste de imagem na P4i |
| Conteúdo fictício publicado por engano | Cinco barreiras (CA-40) |
| Texto real na imagem de teste, ou fictício na real, pelos títulos e descrições | Origem e consumo provados nos dois sentidos (CA-48); ativação em um só conjunto |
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
| Checkout seguro no `BEGIN` | Pool isolado com descarte de conexão perdida |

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
| Textos de SEO nos catálogos, trocados inteiros na imagem de teste | A interface deixaria de ser a mesma nas duas imagens |
| Textos de SEO em um quinto arquivo de `content/` | Mudaria o contrato, os hashes e a montagem dos quatro arquivos sem necessidade |
| Textos de SEO por variável de ambiente | Poria texto editorial em argumentos, camadas e logs do build |

### Migração e reversão

- **P4c e P4d:** ampliar os quatro JSON de conteúdo e os arquivos de SEO da P4b nas respectivas origens, sem novos JSON. Em cada etapa, integrar juntos contrato fechado, arquivos, hashes da massa de teste, leitores, rota, mapa, renderização e [provas da CI](#controles-de-projetos-contato-e-home). Sem `linkLabels`, valem os rótulos genéricos; sem `homeLinkLabel`, nenhum resumo é inferido. Na P4d, incluir `contactCopy` nos dois idiomas, com texto completo onde houver canais. Os leitores anteriores rejeitam chaves novas: reverter cada conjunto inteiro, em ordem inversa, restaurando arquivos, hashes e expectativas correspondentes. Preservar os caminhos, a v13 da P4b e a exceção da Vercel até a substituição prevista.
- **Reversão da transição da P4d:** recuperar os dez HTML provisórios juntos, sem misturar builds.
  1. **Recuperação operacional imediata:** com autorização, respeitando o [congelamento do alias](#o-que-muda-com-o-corte) e as [regras vigentes da Vercel](002-web-astro.md#migração-e-reversão), usar o Instant Rollback para o deployment anterior elegível com o provisório completo. Conferir o conjunto no ar. O rollback suspende a atribuição automática dos domínios e não reverte o código.
  2. **Reversão do código:** em PR sobre a `main` certificada (inventário da base exata e última tentativa verde do push mais recente desse SHA), restaurar o conjunto anterior, inclusive `showcase/`, exceção, comando de sobreposição, configuração gerada, guardas e sitemap provisório. Para cada teste removido em relação à base, incluir declaração nova e justificada em `removals` com a [identidade exata](../aicontext/testes.md#o-que-o-job-ci-garante). Incluir changeset novo quando aplicável. Exigir `ci` verde no topo do PR antes de integrar e conferir a CI do push na `main`.
  3. **Publicação e prova no ar:** com a CI verde e a reativação autorizada, se houver rollback ativo, promover o deployment da reversão para sair desse estado. Confirmar no painel a publicação automática, o SHA de produção igual ao topo da `main` e, no ar, os dez HTML, sitemap, fragmentos, redirecionamentos e SEO do provisório. Confirmar que o próximo commit da `main` entra sem intervenção manual.

  A exceção de [reversão exata do último squash](../aicontext/releases.md#estado-atual) só vale para push persistentemente vermelho nas condições estritas do guia. Um incidente na Vercel não aciona essa exceção.
- URLs e banco só recebem acréscimos. A imagem anterior funciona com o banco novo.
- **Antes do corte, nas demais fatias:** `git revert` da fatia; a Vercel republica se os deploys estiverem ativos. **Depois:** voltar os slots ao digest anterior; o blog passa a `404`, e o schema continua no backup.
- Reverter slots não reverte a geração editorial. Impedir jobs antigos ou avulsos que ignorem intenção, recibo, vetos ou conferência, inclusive `term` da P4n. Sem versão compatível, manter o canal fechado e recuperar os demais serviços conforme a 004.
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

**D1. Blog dinâmico.** O proprietário escolheu o blog sem novo build e incluiu as [emendas à P3](#emendas-propostas-à-spec-004) na revisão final. A spec e o plano foram [aprovados](https://github.com/alfredo-petri/portfolio/pull/39#issuecomment-8172179436). A web só lê publicações pelo canal interno; os logins da API e do backup podem ler rascunhos no banco. A P4 acrescenta um quinto login para edição. Guardar os originais: publicações posteriores ao backup podem se perder e o blog fica fechado até a [conferência](#conferência-depois-de-restaurar).

**D2. Mídia.** Usar `media.alfredopetri.dev.br`. Antes de ativar P4m, concluir o provisionamento autorizado do bucket público separado do backup, credencial exclusiva e DNS; verificar HTTPS, leitura, CORS, cache e isolamento das escritas conforme RM1–6. O upload já torna o arquivo público. Retirar o artigo não o apaga; após a remoção, o cache pode servi-lo por até 24 h.

**D3. Contato.** Ativar o formulário somente após comprovar a [leitura no admin](#6-contato-o-que-é-reaproveitado) e validar o aviso completo por idioma (RC8). Até lá, apenas canais autorizados.

**D4. Publicação.** Antes da tela administrativa, o operador usa os [comandos editoriais](#comandos-do-operador) com Markdown por idioma. Criar rascunho, confirmar publicação de uma revisão e abrir o canal são ações distintas.

**D5. Identidade.** Manter as cores atuais do Hybrid na [direção alpina](../aicontext/identidade-visual.md#direção-de-arte-das-cenas). A integração do Morpheus fica na P5.

**D6. Cópia pelo operador.** A cada alteração protegida, o comando guarda e confere a [prova cumulativa fora da VPS](#cópia-pelo-operador) no equipamento do operador. Um inventário independente determina a versão vigente. Sem comprovação de atualidade, o blog aguarda conferência. A recuperação dos demais serviços segue a 004, com o mesmo contrato de backup no R2.

**D7. Textos de SEO.** Separar por idioma e origem o H1 anterior da Home e os títulos, descrições e identidade usados em SEO, com [contexto e prova próprios](#textos-de-seo-por-origem) no build de teste. A interface genérica continua nos catálogos comuns, e o visitante não percebe a migração da P4b.

**[Emenda aprovada para P4c e P4d](#ampliação-para-projetos-e-contato):** SEO próprio de Projetos e Contato por idioma, apresentação como título principal da Home (com o título anterior na ausência de perfil), rótulos específicos dos projetos, texto de Contato e vínculos dos dois resumos autorizados nos quatro arquivos atuais. A CI verifica o conteúdo visível e sua origem. Preservar a redação e a ordem autorizadas.

## Insumos para publicação

Pesquisa autorizada pode embasar propostas e traduções em ambiente privado. Preparar primeiro em inglês, com versão `pt-BR` explícita. Não inferir fatos, resultados, vínculos ou autoria. Antes de versionar, enviar mídia pública ou publicar, o proprietário valida o conteúdo e a anonimização e autoriza **cada item e versão em cada idioma**. Experiência exige sua revisão, inclusive nos resumos da Home. Uma autorização não se estende à tradução ou a uma edição posterior.

Manter fontes, rascunhos de pesquisa e evidências privadas fora do Git e dos artefatos públicos. Conferir também campos compartilhados, IDs, slugs, links, imagens, descrições e SEO. Se faltar validação, omitir o item ou a versão, sem inventar substitutos. Essa revisão é editorial; build, testes e execução não consultam as fontes. Exercitar os casos abaixo com dados fictícios.

| Superfície | Mínimo por idioma | Opcionais, ausência e geração |
| --- | --- | --- |
| Abertura da Home | `headline` e `introduction` para apresentar o perfil; SEO da Home sempre completo | Especialidades opcionais. Na P4d, `headline` é o H1; perfil `null` mantém `seo.home.heading` |
| Destaques da Home | Projetos locais com `featured: true`; resumos locais com `homeLinkLabel` e destino publicado | Até 3 por seleção, após os filtros. Sem elegíveis, omitir a seção correspondente |
| Sobre | Perfil com `headline`, `introduction` e `biography` | Foto, especialidades, credenciais e links profissionais opcionais. Sem biografia, `404`. Com o mínimo local atendido, incluindo biografia não vazia, e [SEO](#ampliação-para-sobre-e-experiência) ausente (título, descrição e nome), é erro de geração, não `404` |
| Experiência | Ao menos um item com ID, período, tecnologias, organização, cargo, resumo e resultados | Fim `null` indica atividade atual. Sem item local, `404`. Com item local válido e [SEO](#ampliação-para-sobre-e-experiência) ausente (título e descrição), é erro de geração, não `404` |
| Projetos | Ao menos um item com ID, slug, título, descrição, tecnologias, tipo, `featured` e `links` | `featured: false` e `links: {}` são válidos. Rótulos específicos opcionais por link. Sem item local, `404`; com item, SEO `projects` obrigatório |
| Contato | Na P4d, algum canal direto autorizado e `contactCopy` completo no idioma | Nenhum canal específico obrigatório. Com canal, SEO `contact` obrigatório. Sem canal, `404` na P4d; na P4l, considerar também o formulário disponível (RC1) |
| Formulário | Dados guardados, finalidade, retenção e canal de eliminação (RC8), além de D3 | Aviso `null` impede o formulário nesse idioma |
| Blog | Artigos publicados para iniciar a divulgação, canal aberto e contingência aposentada | Sem artigos, seguir os [estados da lista](#estados) |
| Foto e imagem social | Se presentes, chave e descrição explícita no idioma | Ambas opcionais. A ausência de uma não impede a outra |

## Referências

[Constituição](../constitution.md) · [Índice de contexto](../aicontext/INDEX.md) · [Spec 002](002-web-astro.md) · [Spec 003](003-api-worker.md) · [Spec 004](004-infraestrutura.md) · [Contato](../aicontext/modulos/contato.md)
