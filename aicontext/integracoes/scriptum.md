# Scriptum: conteúdo, agentes e colaboração

Disponível na [v0.1.0](https://github.com/alfredo-petri/scriptum/tree/v0.1.0/docs): leitura de guias. O [CMS](https://github.com/alfredo-petri/scriptum/blob/v0.1.0/docs/editorial.md) e o [executor de agentes](https://github.com/alfredo-petri/scriptum/blob/v0.1.0/docs/agents.md) são contratos planejados.

## Fronteira editorial

Contratos originais de referência para a migração, ainda sem implementação:

```ts
interface PostRepository {
  listPosts(): Promise<PostSummary[]>
  getPostBySlug(slug: string): Promise<Post>
}

type PostType = "article" | "case-study" | "technical-project" | "short-note"

interface PostRendererAdapter {
  type: PostType
  render(post: Post): React.ReactNode
}
```

`PostList` recebe resumos públicos em um contexto já limitado à organização e ao idioma. Escopo, paginação e semântica de ausência precisam ser fixados antes do adapter SQL. Não misturar rascunho, prévia ou acesso administrativo nessa leitura pública.

`PostBase` seleciona o `PostRendererAdapter` por `post.type`. A migração do retorno React para composição Astro requer contrato explícito. Tratar alterações dessas interfaces como incompatíveis e revisar os consumidores antes de adotá-las.

Tiptap JSONB com schema de blocos permitidos: texto, código, diagramas, imagens, tabelas, comparações e exemplos interativos cadastrados. Resolver mídia pelo [contrato de storage](storage.md). Conteúdo humano ou gerado não executa scripts. A publicação por idioma respeita [i18n](../internacionalizacao.md).

## Agentes

O host fornece políticas, credenciais por referência, telemetria e adapters. AI SDK com OpenAI, Anthropic, Gemini, [OpenCode](https://opencode.ai/docs/console/api/ai-sdk/) e [Command Code](https://commandcode.ai/docs/provider) conforme acesso à API. Modelos declaram capacidades, custo, limites e alternativas. Avaliar [Integrações](https://github.com/nandobfer/integracoes/tree/v0.28.0) por módulo, sem vincular a aplicação a Mongo ou Next.

Trabalhos no pg-boss com histórico de etapas, versões imutáveis e propostas. Aceitar proposta e publicar são comandos diferentes. Revalidar concorrência, idioma e autorização conforme [arquitetura](../arquitetura.md). Verificar que UI e MCP geram um único efeito para a mesma operação.
