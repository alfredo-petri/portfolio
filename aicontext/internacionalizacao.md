# Internacionalização e SEO

**Contrato aprovado:** `en` padrão sem prefixo, `pt-BR` secundário com caminho `/pt-br`. O identificador de idioma não é o slug. Abrange site, administração, e-mails, validações, SEO, notas de versão e conteúdo editorial. Bibliotecas recebem o conjunto de idiomas do host.

| Inglês | Português |
| --- | --- |
| `/` | `/pt-br` |
| `/about` | `/pt-br/sobre` |
| `/experience` | `/pt-br/experiencia` |
| `/projects` | `/pt-br/projetos` |
| `/contact` | `/pt-br/contato` |
| `/blog/software-architecture` | `/pt-br/blog/arquitetura-de-software` |

**Implementado (0.3.0):** o [registro de rotas](../apps/web/src/i18n/routes.ts) define `en` sem prefixo e `pt-BR` em `/pt-br`, troca de idioma por ID de rota e `alternates` absolutos com `x-default`. Desde a P4a, ele registra todas as páginas do site, e `alternates` recebe só os [caminhos publicados](modulos/portfolio.md#conteúdo-versionado): sem inglês, não há `x-default`. Registrar um caminho não publica a página. Os [catálogos](../apps/web/src/i18n/messages/en.json) em inglês e [português](../apps/web/src/i18n/messages/pt-BR.json) têm as mesmas chaves; o inglês define o tipo, e `t(locale, chave)` resolve as mensagens. O H1 da Home e os títulos e descrições de SEO não ficam neles: são [textos do conteúdo, por origem](modulos/portfolio.md#textos-de-seo-por-origem). O site não detecta idioma por `Accept-Language` nem lê o cookie `NEXT_LOCALE` do protótipo. As URLs antigas (`/en`, `/pt-BR`, com ou sem barra final) chegam ao destino em um salto pelas [regras ordenadas](../apps/web/src/i18n/legacy-redirects.ts) geradas no `vercel.json`; as cadeias aceitas estão na [spec 002](../specs/002-web-astro.md#redirecionamentos-antigos).

**Uma só fonte de disponibilidade (P4a):** cabeçalho, alternador, `hreflang` e sitemap leem o mesmo mapa por ID e idioma. Sem equivalente, o [alternador](../apps/web/src/i18n/language-target.ts) leva à saída (Home ou lista do blog), diz o destino e nunca entra no `hreflang`. O alternador é o segundo foco, logo depois do salto, e vem antes de todo o menu no HTML. Ele mostra os códigos `EN` e `PT-BR` nessa ordem, e só o outro idioma é link, com nome como `PT-BR: Português (Brasil)` ou, na saída, `PT-BR: página inicial, Português (Brasil)`. Nos catálogos, `language.switchTo` é o nome do outro idioma e `switchToHome` e `switchToBlog` são só o destino, todos escritos no idioma de destino. O build Node grava o mapa em `dist/server/pages.json`; o servidor monta o sitemap com ele e não inicia sem uma lista válida. No build estático, os pares do sitemap também vêm do mapa, porque o plugin do Astro só reconhece caminhos iguais.

**Chip da vitrine (V1):** nas [páginas provisórias da Vercel](modulos/portfolio.md#páginas-provisórias-na-vercel), o alternador é o chip `EN | PT-BR`, em ordem fixa nos dois idiomas. O atual é texto. O outro é link para a mesma página, com `lang`, `hreflang` e nome acessível com o código e o idioma por extenso (`PT-BR: Português (Brasil)`), e é o segundo foco, logo depois do salto. Vem antes do menu no HTML, embora apareça à direita dele em telas largas, para manter a posição com menus de tamanhos diferentes. Todas as páginas da vitrine existem nos dois idiomas, por isso ela não tem saída alternativa nem aviso. O do Astro, descrito acima, tem a mesma posição e os mesmos nomes, mais a saída e o aviso.

## Critérios para a web e o CMS

- Roteamento e tradução são responsabilidades distintas. Manter catálogos de mensagens tipados por locale e IDs estáveis para posts, projetos e experiências. Sem strings de interface hardcoded.
- Cada tradução tem slug, corpo, resumo, título, alt, SEO, estado e data próprios. Unicidade por organização, idioma e slug. Marcar a tradução desatualizada se a base mudar; nunca publicar por fallback implícito.
- Usar `html[lang]`, canonical próprio, `hreflang` recíproco entre versões publicadas, Open Graph, Twitter Cards, JSON-LD e robots. Incluir URLs do CMS no sitemap além das páginas de build. Não indexar admin, prévias ou rascunhos.
- Validar navegação direta, alternância, texto longo, ausência de tradução e metadata por idioma. Um slug privado não deve surgir na listagem de outra língua.
- Na [P4](../specs/005-site-publico.md#rotas-e-urls), preservar a posição ordinal nativa do alternador mesmo com menus assimétricos. Um destino alternativo de navegação não é um par de SEO. A imagem social exige descrição explícita no idioma da página, inclusive quando as duas versões usam o mesmo arquivo.
