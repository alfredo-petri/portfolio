# Portfólio público

**Objetivo:** ajudar engenheiros e gestores a avaliar trajetória, resultados e decisões técnicas. Existe uma Home inicial. Apresentação, Sobre, Experiência, Projetos e Blog são planejados na [Spec 005](../../specs/005-site-publico.md), aprovada; a P4a entregou o registro de rotas e o conteúdo versionado, sem página nova.

Na P4, a [direção alpina](../identidade-visual.md#direção-de-arte-das-cenas) acompanha a composição sem mudar o percurso por teclado. Antes de incluir conteúdo público, conferir os [insumos e a autorização por item e idioma](../../specs/005-site-publico.md#insumos-para-publicação). A estrutura das páginas pode ser verificada com dados fictícios.

- Home: apresentação profissional, especialidades, projetos em destaque, experiência resumida, últimos artigos e contato. Sobre aprofunda histórico, credenciais relevantes e links profissionais. Os [links de Sobre e canais de Contato](../../specs/005-site-publico.md#conteúdo-versionado) são independentes e autorizados por idioma.
- Experiência: itens revisados pelo proprietário, do mais recente ao mais antigo, com âncora estável por ID. Mostrar na Home somente resumos autorizados no idioma.
- Projetos: showcase filtrável por tecnologia, com links opcionais e destaque. Modelo planejado: `slug`, `title`, `description`, `stack: string[]`, `links: {github?, live?}`, `featured: boolean`, `type: web | mobile | api | library | other`. Conteúdo por idioma, stack compartilhada. Grid inicial 1/2/3 colunas com cards flat e `gap-4`, respeitando a variante selecionada.
- Blog: consultar [Scriptum](../integracoes/scriptum.md). Mostrar apenas publicações do idioma solicitado. Prever sumário, data, tempo de leitura, categorias e exemplos acessíveis. Estados de lista, tipografia e contraste seguem o [design system](../design-system.md).
- Datas por idioma: atualizar sem retirar preserva o início do período ativo e a posição na lista e no feed. Após retirada, a revisão fica `published` no histórico e não pode voltar ao ar. Republicar exige nova revisão aprovada, mesmo com conteúdo idêntico. Mantém artigo, idioma, slug e GUID, mas reinicia as datas e a ordenação só nesse idioma. Ver os [comandos editoriais](../../specs/005-site-publico.md#comandos-do-operador) e o [mapeamento das datas](../../specs/005-site-publico.md#portas-editoriais).
- Corrigir nome ou slug de termo compartilhado muda artigos e filtros do idioma sem nova revisão ou data do artigo. Na [conferência após restauração](../../specs/005-site-publico.md#referência-entre-ciclos), verificar também associações, ordem, localizações ausentes e colisões. Aceitar uma revisão ou republicar não libera termo vetado.
- Contato segue o [fluxo de mensagem](contato.md). Comentários serão autenticados e moderáveis; critérios de abertura do cadastro ficam para a spec de comunidade.

## Conteúdo versionado

Implementado na P4a. Perfil, experiência, projetos e configuração do site ficam em [`apps/web/content/`](../../apps/web/content), um JSON por assunto, hoje vazios. O [contrato](../../specs/005-site-publico.md#conteúdo-versionado) é validado pelo [schema](../../apps/web/src/content/schema.ts) quando a configuração do Astro carrega: conteúdo inválido impede build, `dev` e checagem de tipos, com o arquivo e o caminho do campo.

- O diagnóstico nunca repete texto dos arquivos, nem nome de chave desconhecida: informa linha e coluna do erro de sintaxe e a ordem da chave no objeto. Por isso os JSON são importados como texto (`?raw`) e lidos por [`read.ts`](../../apps/web/src/content/read.ts). Não trocar por importação direta de JSON nem repassar a mensagem do `JSON.parse`, que cita o conteúdo.
- Arquivo ausente falha o build; idioma ausente é `null` e não falha.
- No [Compose de desenvolvimento](../../infra/compose/compose.development.yml), a observação de arquivos do serviço `web` cobre `apps/web/src`, não `apps/web/content`. Depois de editar os JSON, reconstruir o serviço, na raiz: `docker compose -f infra/compose/compose.development.yml up --build web`. Com `pnpm dev`, isso não é necessário.
- Declarar sempre os dois idiomas; `null` é ausência. O build lista o que falta por idioma (`no content in …`) e segue. Um item sem versão no idioma aparece pela coleção e pela posição no arquivo, a partir de 1 (`projects item 2 of 2`), nunca pelo ID, que pode conter nomes.
- O ano zero é recusado, porque `<time datetime>` exige ano positivo. Datas comparam na precisão comum: `2024` não é antes nem depois de `2024-05`. Nenhuma pode passar do mês do build.
- [`pages.ts`](../../apps/web/src/content/pages.ts) decide quais páginas existem por idioma. Ao criar uma página, incluir a rota em `BUILT_ROUTES` na mesma fatia e atualizar a lista esperada no [teste da imagem](../../infra/docker/test/integration/release-images.integration.test.mts). O servidor só aceita na lista os caminhos do registro, cada um na sua página e idioma. O build falha se as páginas geradas diferirem das publicadas.
- Imagem social: o [par de URL e descrição](../../apps/web/src/site/seo.ts) só sai com origem pública de mídia, que ainda não existe. A ligação com `site.json` fica para quando ela for provisionada (D2, P4m).
- **Convenções confirmadas pelo proprietário**, que o schema aplica e a spec não detalha. Mudar uma delas exige nova decisão:
  - IDs de experiência e de projeto e slugs de projeto: minúsculas ASCII, dígitos e hífens simples.
  - Segmentos das chaves em `site/`: minúsculas ASCII e dígitos, com `.`, `_` ou `-` simples entre eles.
  - Esquema por tipo: e-mail só `mailto:`, com um endereço e sem parâmetros; LinkedIn, GitHub e links de projeto só `https://`.
  - Mês do build calculado em UTC.
  - Ao menos um valor em `technologies`, `stack` e `results`: é a leitura da tabela de [insumos mínimos](../../specs/005-site-publico.md#insumos-para-publicação); o tipo do contrato aceitaria lista vazia.
- Conteúdo de teste é sempre inventado, e há dois. [`src/test/content.ts`](../../apps/web/src/test/content.ts) monta itens avulsos para os testes de unidade. [`test/content/`](../../apps/web/test/content) tem os quatro JSON completos, nos dois idiomas e com 12 projetos, de que só a [imagem de teste](../infraestrutura.md#imagem-web-com-conteúdo-de-teste-p4r) é construída. Todo texto deles tem “fictional” ou “fictício”, e os endereços são `example.com` ou `example.org`. Isso não reserva nada: o conteúdo do site pode usar qualquer ID ou slug que o schema aceite. O Tailwind não lê nenhuma das duas pastas de JSON.
- O build lê sempre `content/`. `WEB_CONTENT=test` não escolhe arquivos: declara que os de teste foram montados ali ([`source.ts`](../../apps/web/src/content/source.ts)). Exige `WEB_ADAPTER=node` e é recusado sempre que houver `VERCEL` ou `VERCEL_ENV`.
- **Origem conferida nos quatro arquivos** ([`origin.ts`](../../apps/web/src/content/origin.ts)). O erro cita só o arquivo, nunca o texto:
  - **Build de teste:** exige os quatro idênticos, byte a byte, aos SHA-256 gravados em [`test-content-digests.json`](../../apps/web/src/content/test-content-digests.json).
  - **Build do site numa cópia (Docker):** `WEB_CONTENT_SHA256` traz os hashes dos quatro arquivos no commit do checkout, tirados **antes** da cópia por [`release-content.mts`](../../scripts/release-content.mts). O Dockerfile exige a variável, e qualquer byte diferente para o build. Uma mudança em `content/` ainda sem commit também para. Nada disso pede aprovação de hash: basta o commit.
  - **Build do site no próprio checkout (Vercel, local):** não há cópia nem variável.
  - **Nos dois:** o que as páginas consomem é comparado, no próprio build, com o que a configuração validou.
- **Sentinela da massa de teste:** todo item e idioma de `test/content/` tem `fixture-7c1e90-<arquivo>`, posta de propósito e sem uso em outro lugar. Ela prova o isolamento nas páginas e nas camadas da imagem real, e recusa um item da massa copiado para o site. Não prova origem: isso é papel dos hashes. O conteúdo do site pode usar qualquer texto, endereço, ID ou título, inclusive os da massa. Não troque a sentinela por palavra comum, prefixo de URL ou título. Depois de mudar `test/content/`, rode `pnpm --filter @portfolio/web test-content:digests`; um teste reprova se os hashes ficarem velhos.

## Páginas provisórias na Vercel

Home, Sobre, Experiência, Projetos e Contato saem de `showcase/` só na Vercel, pela [exceção temporária da Spec 005](../../specs/005-site-publico.md#exceção-temporária-na-vercel).

- O comando de build da Vercel roda [`showcase/build.mjs`](../../showcase/build.mjs) depois do Astro. Ele grava em `apps/web/dist` os dez `index.html`, `showcase.css`, `sitemap-0.xml` e `/fonts/`. A 404, os outros arquivos, `robots.txt` e o índice do sitemap continuam os do Astro.
- O texto aprovado fica em `showcase/content.json`, separado de `apps/web/content/`. Mudar um não muda o outro.
- Os caminhos repetem o [registro de rotas](../../apps/web/src/i18n/routes.ts). Rota diferente em `content.json` para o build antes de gravar qualquer página.
- Fora de `VERCEL_ENV=production`, as páginas são geradas como prévia, sem indexação.
- Os textos de interface, em inglês e português, são próprios de `showcase/`. Não vêm dos catálogos do Astro.
- **Tema:** sem escolha salva, segue o sistema e acompanha suas mudanças, inclusive sem JavaScript, quando o controle não aparece. O `switch` inverte o tema que está na tela: se o novo difere do sistema, grava `light` ou `dark` na chave `theme` do navegador; se coincide, remove a chave. Valores já gravados valem, e `system`, ausente, inválido ou com leitura bloqueada significa seguir o sistema. Se gravar ou remover falhar, a troca vale na página, mesmo ao voltar do cache de navegação. No HTML, `:root[data-theme]` só existe com escolha; sem ela, o CSS usa `prefers-color-scheme`.
- **Idioma:** o chip `EN | PT-BR` segue a [regra do alternador](../internacionalizacao.md#critérios-para-a-web-e-o-cms).
- **Contato:** a pergunta é a maior voz da página e cada canal é um bloco clicável com o endereço visível. LinkedIn vem primeiro e em destaque, seja qual for a ordem em `content.json`; os demais seguem a ordem do arquivo. O build recusa LinkedIn e GitHub fora de `https://` e e-mail que não seja `mailto:` com um só endereço simples, sem parâmetros nem caracteres codificados.
- **Cenas:** [`scenes.mjs`](../../showcase/scenes.mjs) insere no HTML os SVG de `showcase/scenes/`, sem requisição própria. As cores e o recorte ficam no fim de `style.css`. Regras de composição no [design system](../design-system.md#páginas-e-cenas) e de arte na [identidade visual](../identidade-visual.md#direção-de-arte-das-cenas).
- **Fontes:** o build copia para `/fonts/` a Geist Sans e a Geist Mono variáveis, só Latin, dos pacotes Fontsource de `apps/web`, com o hash do conteúdo no nome e a licença OFL ao lado. Sem os pacotes instalados, ele para antes de gravar. Só a Sans é pré-carregada. Os `@font-face` entram no início de `showcase.css`; o teste compara com [`fonts.ts`](../../apps/web/src/styles/fonts.ts) a origem dos dois WOFF2, `unicode-range`, `font-display: optional`, `font-weight: 100 900` e `font-style: normal`. O [`vercel-config.ts`](../../apps/web/src/deploy/vercel-config.ts) dá cache de um ano, imutável, só a `/fonts/*.woff2`.
- A composição de Contato existe só nestas páginas. O Astro já tem o próprio chip e o próprio `switch`, com o mesmo comportamento, e [cópias das cenas](../design-system.md#páginas-e-cenas), iguais por teste; ele só substitui a vitrine na [troca conjunta](../../specs/005-site-publico.md#entregas-visuais-e-transição).
- Na Home, entram até 3 projetos com texto no idioma e `featured: true`, na ordem do catálogo, filtrando os dois critérios antes do limite. Sem nenhum elegível, a seção de projetos e seu CTA são omitidos nesse idioma. Em Projetos, aparecem todos os itens com texto no idioma, sem filtro nem limite nesta versão. As dez páginas não têm RUM.
- A [autorização por item e idioma](../../specs/005-site-publico.md#insumos-para-publicação) vale também para `showcase/content.json`. Nenhum dado privado entra ali, porque o repositório é público.
- O teste [`scripts/showcase.test.mts`](../../scripts/showcase.test.mts) usa só dados fictícios, da massa em [`showcase-fixture.mts`](../../scripts/showcase-fixture.mts).
- `pnpm build`, `pnpm dev` e as imagens Docker não usam `showcase/`.
- Ao publicar as páginas em Astro, remover `showcase/`, o teste [`showcase-parity.test.ts`](../../apps/web/src/components/landscape/showcase-parity.test.ts), o trecho do comando e a regra de cache de `/fonts/` em [`vercel-config.ts`](../../apps/web/src/deploy/vercel-config.ts) (e gerar `vercel.json` de novo), a linha do `.dockerignore`, esta seção e a exceção da spec.

## Como verificar

Testar teclado e navegação em telas pequenas, filtro com e sem resultado, links ausentes, artigo sem tradução e rascunho que não pode aparecer na busca ou no sitemap.

## Pautas iniciais

Arquitetura React, hidratação, TanStack Query e renderizações; acessibilidade e listas virtuais no mobile; Fastify, contratos e persistência; CI/CD, containers e observabilidade. Ideias não são artigos publicados.
