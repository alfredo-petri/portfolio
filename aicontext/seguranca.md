# Identidade, autorização e auditoria

**Arquitetura alvo:** leitura pública sem autenticação; administração autenticada. Better Auth com PostgreSQL e Fastify para identidade, sessões e OAuth. Autorização contextual própria no caso de uso, nunca apenas no botão, no prompt ou no middleware de apresentação.

## Política inicial

| Papel | Responsabilidade prevista |
| --- | --- |
| Owner | Administração integral da própria organização, configuração e delegação |
| Admin | Operação administrativa dentro das concessões |
| Editor | Revisão e publicação em idiomas concedidos |
| Contributor | Próprios rascunhos e envio à revisão |
| Moderator | Moderação de comentários |
| Reader | Interação pública autenticada |

Negar por padrão. Checar organização, ator, ação, proprietário do recurso, idioma e estado. Revalidar no momento de executar, inclusive após agendamento ou aprovação. Políticas de autoaprovação e duração de delegação precisam de definição na spec de identidade. Não conceder permissões pela simples inclusão em uma organização.

**Aprovado na [Spec 003](../specs/003-api-worker.md):** login por GitHub OAuth com cadastro fechado (só entra quem tem concessão). Organização em tabela própria, com um registro inicial; concessões próprias em `access_grant` com papel, idiomas, expiração e revogação. Better Auth não decide permissões. A decisão é tomada na transação do efeito, e jobs reavaliam a concessão atual antes de agir. Idempotência por organização, ator, ação e chave, com hash do recurso e do corpo. O bootstrap exige `PORTFOLIO_ORGANIZATION_ID` válido (UUID), o mesmo ID usado pela API, e falha antes de gravar se ausente ou inválido; repetir com o mesmo ID não duplica organização, usuário nem concessão, e concessão expirada ou revogada não é considerada ativa. Com várias concessões ativas, cada uma autoriza sozinha a ação e o idioma, sem cruzar atributos entre concessões; revogadas e expiradas são ignoradas, os idiomas autorizados são a união e a concessão autora é registrada de forma determinística (papel `owner` antes de `admin`, depois menor `id`). Ação que exige idioma sem idioma no recurso é negada.

## MCP, agentes e privacidade

- O MCP documental local recebe apenas `docs/`, a identidade da versão e a skill de leitura. Não incluir informações operacionais privadas no manual. Para servidores remotos, OAuth com recurso e escopos próprios. Filtrar descoberta e verificar novamente a chamada.
- Ator de sistema e usuário delegado são identidades distintas. Permissão efetiva é a interseção do delegante, organização, agente, ferramenta e escopos atuais. Nova ferramenta sensível começa desabilitada. Skills são instruções. Ações sensíveis requerem aprovação humana registrada; ações destrutivas/irreversíveis exigem confirmação explícita.
- Validar com Zod no servidor mesmo com validação cliente. Registrar auditoria de ator, organização, ação, revisão e resultado. Sem conteúdo privado, PII, corpos de requisições, credenciais ou prompts nos logs. Configuração privada injetada em runtime; nunca em Git, imagem, exemplos ou cliente.

Testar recurso próprio versus alheio, outra organização com os mesmos IDs lógicos, idioma não concedido, ação revogada e equilíbrio UI/API/MCP. Uma recusa não grava efeito de negócio.
