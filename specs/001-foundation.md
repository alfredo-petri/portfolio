# 001 — Fundação documental e contratos

**Aprovado:** migrar governança, iniciar as bibliotecas públicas independentes e oferecer leitura MCP local da documentação de consumo. **Motivo:** o produto passa a incluir administração e publicação multilíngue; o protótipo serve apenas como referência de transição.

## Contratos

- [Morphic](../aicontext/integracoes/morpheus.md): aparência, restrições e revisões.
- [Scriptum](../aicontext/integracoes/scriptum.md): publicação, traduções e agentes.
- [Mídia](../aicontext/integracoes/storage.md): chaves e URLs via adapter.
- [Documentação MCP](../docs/mcp.md): descoberta, busca e leitura somente do conteúdo de uso. Controle por caso de uso para os futuros servidores remotos.

## Plano e aceite

1. [x] Substituir a constituição e o índice. Confirmar o caminho de leitura de uma tarefa de UI e outra de autorização. Nenhuma dependência de guias inexistentes.
2. [x] Separar decisões, estado implementado e pendências. Conferir referências e preservar requisitos aplicáveis do protótipo.
3. [x] Publicar Morphic e Scriptum em repositórios irmãos MIT, com governança, especificação, versões e guias próprios.
4. [x] Verificar com cliente MCP que 100% dos Markdown de consumo de cada checkout são acessíveis por tool e URI, com o texto original, e que uma tentativa de ler o contexto interno falha.

## Verificação

O [índice](../aicontext/INDEX.md) encaminha tarefas de UI a Design system e de autorização a Segurança. Para repetir a verificação dos manuais, preparar o [leitor](../docs/mcp.md), executar `pnpm docs:check` no Portfolio e `pnpm test` em cada biblioteca. A suíte compara os arquivos do checkout com o que o cliente recebe, sem depender de uma contagem fixa.

## Sequência após a entrega

O protótipo já usa pnpm. Especificar em fatias: migração da web para Astro e React no workspace; API, autorização e worker; containers, telemetria e entrega; resolvedor visual; conteúdo e tradução; páginas públicas; admin, agentes, colaboração e paridade MCP. Exigir critérios, contratos e plano aprovados por fatia. A instalação de serviços e a troca de DNS não fazem parte da fundação documental.
