# Internacionalização e SEO

**Contrato aprovado:** `en` padrão sem prefixo, `pt-BR` secundário com caminho `/pt-br`. O identificador de idioma não é o slug. Abrange site, administração, e-mails, validações, SEO, notas de versão e conteúdo editorial. Bibliotecas recebem o conjunto de idiomas do host.

| Inglês | Português |
| --- | --- |
| `/` | `/pt-br` |
| `/about` | `/pt-br/sobre` |
| `/projects` | `/pt-br/projetos` |
| `/blog/software-architecture` | `/pt-br/blog/arquitetura-de-software` |

**Implementado (0.3.0):** o [registro de rotas](../apps/web/src/i18n/routes.ts) define `en` sem prefixo e `pt-BR` em `/pt-br`, troca de idioma por ID de rota e `alternates` absolutos com `x-default`. Os [catálogos](../apps/web/src/i18n/messages/en.json) em inglês e [português](../apps/web/src/i18n/messages/pt-BR.json) têm as mesmas chaves; o inglês define o tipo, e `t(locale, chave)` resolve as mensagens. O site não detecta idioma por `Accept-Language` nem lê o cookie `NEXT_LOCALE` do protótipo. As URLs antigas (`/en`, `/pt-BR`, com ou sem barra final) chegam ao destino em um salto pelas [regras ordenadas](../apps/web/src/i18n/legacy-redirects.ts) geradas no `vercel.json`; as cadeias aceitas estão na [spec 002](../specs/002-web-astro.md#redirecionamentos-antigos).

## Critérios para a web e o CMS

- Roteamento e tradução são responsabilidades distintas. Manter catálogos de mensagens tipados por locale e IDs estáveis para posts, projetos e experiências. Sem strings de interface hardcoded.
- Cada tradução tem slug, corpo, resumo, título, alt, SEO, estado e data próprios. Unicidade por organização, idioma e slug. Marcar a tradução desatualizada se a base mudar; nunca publicar por fallback implícito.
- Usar `html[lang]`, canonical próprio, `hreflang` recíproco entre versões publicadas, Open Graph, Twitter Cards, JSON-LD e robots. Incluir URLs do CMS no sitemap além das páginas de build. Não indexar admin, prévias ou rascunhos.
- Validar navegação direta, alternância, texto longo, ausência de tradução e metadata por idioma. Um slug privado não deve surgir na listagem de outra língua.
- Na [P4 em revisão](../specs/005-site-publico.md#rotas-e-urls), preservar a posição ordinal nativa do alternador mesmo com menus assimétricos. Um destino alternativo de navegação não é um par de SEO. A imagem social exige descrição explícita no idioma da página, inclusive quando as duas versões usam o mesmo arquivo.
