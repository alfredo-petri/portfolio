# Portfólio público

**Objetivo:** ajudar engenheiros e gestores a avaliar trajetória, resultados e decisões técnicas. Existe uma Home inicial. Apresentação, Sobre, Projetos e Blog são planejados. Proposta na [Spec 005](../../specs/005-site-publico.md), com aprovação pendente.

- Home: apresentação profissional, especialidades, projetos em destaque, experiência resumida, últimos artigos e contato. Sobre aprofunda histórico, credenciais relevantes e links profissionais.
- Projetos: showcase filtrável por tecnologia, com links opcionais e destaque. Modelo planejado: `slug`, `title`, `description`, `stack: string[]`, `links: {github?, live?}`, `featured: boolean`, `type: web | mobile | api | library | other`. Conteúdo por idioma, stack compartilhada. Grid inicial 1/2/3 colunas com cards flat e `gap-4`, respeitando a variante selecionada.
- Blog: consultar [Scriptum](../integracoes/scriptum.md). Mostrar apenas publicações do idioma solicitado. Prever sumário, data, tempo de leitura, categorias e exemplos acessíveis. Estados de lista, tipografia e contraste seguem o [design system](../design-system.md).
- Contato segue o [fluxo de mensagem](contato.md). Comentários serão autenticados e moderáveis; critérios de abertura do cadastro ficam para a spec de comunidade.

## Como verificar

Testar teclado e navegação em telas pequenas, filtro com e sem resultado, links ausentes, artigo sem tradução e rascunho que não pode aparecer na busca ou no sitemap.

## Pautas iniciais

Arquitetura React, hidratação, TanStack Query e renderizações; acessibilidade e listas virtuais no mobile; Fastify, contratos e persistência; CI/CD, containers e observabilidade. Ideias não são artigos publicados.
