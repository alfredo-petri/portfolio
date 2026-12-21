# Internacionalização e SEO

**Contrato aprovado:** `en` padrão sem prefixo, `pt-BR` secundário com caminho `/pt-br`. O identificador de idioma não é o slug. Abrange site, administração, e-mails, validações, SEO, notas de versão e conteúdo editorial. Bibliotecas recebem o conjunto de idiomas do host.

| Inglês | Português |
| --- | --- |
| `/` | `/pt-br` |
| `/about` | `/pt-br/sobre` |
| `/projects` | `/pt-br/projetos` |
| `/blog/software-architecture` | `/pt-br/blog/arquitetura-de-software` |

**Transição:** a configuração [do protótipo](../src/i18n/routing.ts) ainda seleciona português como padrão, com [mensagens em inglês](../src/messages/en.json) e [português](../src/messages/pt-BR.json) limitadas a metadados e navegação. Não presumir o contrato futuro no roteador atual. Ao migrar para Astro, mapear URLs antigas, evitar loops e preservar o destino ao alternar idioma por ID, não por troca textual do slug.

## Critérios para a web e o CMS

- Roteamento e tradução são responsabilidades distintas. Manter catálogos de mensagens tipados por locale e IDs estáveis para posts, projetos e experiências. Sem strings de interface hardcoded.
- Cada tradução tem slug, corpo, resumo, título, alt, SEO, estado e data próprios. Unicidade por organização, idioma e slug. Marcar a tradução desatualizada se a base mudar; nunca publicar por fallback implícito.
- Usar `html[lang]`, canonical próprio, `hreflang` recíproco entre versões publicadas, Open Graph, Twitter Cards, JSON-LD e robots. Incluir URLs do CMS no sitemap além das páginas de build. Não indexar admin, prévias ou rascunhos.
- Validar navegação direta, alternância, texto longo, ausência de tradução e metadata por idioma. Um slug privado não deve surgir na listagem de outra língua.
