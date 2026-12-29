# Portfólio público

**Objetivo:** ajudar engenheiros e gestores a avaliar trajetória, resultados e decisões técnicas. Existe uma Home inicial. Apresentação, Sobre, Experiência, Projetos e Blog são planejados na [Spec 005](../../specs/005-site-publico.md), com aprovação pendente.

Na P4, a [direção alpina](../design-system.md#direção-alpina-da-p4) acompanha a composição sem mudar o percurso por teclado. Antes de incluir conteúdo público, conferir os [insumos e a autorização por item e idioma](../../specs/005-site-publico.md#insumos-para-publicação). A estrutura das páginas pode ser verificada com dados fictícios.

- Home: apresentação profissional, especialidades, projetos em destaque, experiência resumida, últimos artigos e contato. Sobre aprofunda histórico, credenciais relevantes e links profissionais. Os [links de Sobre e canais de Contato](../../specs/005-site-publico.md#conteúdo-versionado) são independentes e autorizados por idioma.
- Experiência: itens revisados pelo proprietário, do mais recente ao mais antigo, com âncora estável por ID. Mostrar na Home somente resumos autorizados no idioma.
- Projetos: showcase filtrável por tecnologia, com links opcionais e destaque. Modelo planejado: `slug`, `title`, `description`, `stack: string[]`, `links: {github?, live?}`, `featured: boolean`, `type: web | mobile | api | library | other`. Conteúdo por idioma, stack compartilhada. Grid inicial 1/2/3 colunas com cards flat e `gap-4`, respeitando a variante selecionada.
- Blog: consultar [Scriptum](../integracoes/scriptum.md). Mostrar apenas publicações do idioma solicitado. Prever sumário, data, tempo de leitura, categorias e exemplos acessíveis. Estados de lista, tipografia e contraste seguem o [design system](../design-system.md).
- Datas por idioma: atualizar sem retirar preserva o início do período ativo e a posição na lista e no feed. Após retirada, a revisão fica `published` no histórico e não pode voltar ao ar. Republicar exige nova revisão aprovada, mesmo com conteúdo idêntico. Mantém artigo, idioma, slug e GUID, mas reinicia as datas e a ordenação só nesse idioma. Ver os [comandos editoriais](../../specs/005-site-publico.md#comandos-do-operador) e o [mapeamento das datas](../../specs/005-site-publico.md#portas-editoriais).
- Corrigir nome ou slug de termo compartilhado muda artigos e filtros do idioma sem nova revisão ou data do artigo. Na [conferência após restauração](../../specs/005-site-publico.md#referência-entre-ciclos), verificar também associações, ordem, localizações ausentes e colisões. Aceitar uma revisão ou republicar não libera termo vetado.
- Contato segue o [fluxo de mensagem](contato.md). Comentários serão autenticados e moderáveis; critérios de abertura do cadastro ficam para a spec de comunidade.

## Como verificar

Testar teclado e navegação em telas pequenas, filtro com e sem resultado, links ausentes, artigo sem tradução e rascunho que não pode aparecer na busca ou no sitemap.

## Pautas iniciais

Arquitetura React, hidratação, TanStack Query e renderizações; acessibilidade e listas virtuais no mobile; Fastify, contratos e persistência; CI/CD, containers e observabilidade. Ideias não são artigos publicados.
