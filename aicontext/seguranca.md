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

**Aprovado e implementado na P2 ([Spec 003](../specs/003-api-worker.md)):** login por GitHub OAuth com cadastro fechado (só entra quem tem concessão). Organização em tabela própria, com um registro inicial; concessões próprias em `access_grant` com papel, idiomas, expiração e revogação. Better Auth não decide permissões. A decisão é tomada na transação do efeito, e jobs reavaliam a concessão atual antes de agir. Idempotência por organização, ator, ação e chave, com hash do recurso e do corpo. O bootstrap exige `PORTFOLIO_ORGANIZATION_ID` válido (UUID), o mesmo ID usado pela API, e falha antes de gravar se ausente ou inválido; repetir com o mesmo ID não duplica organização, usuário nem concessão, e concessão expirada ou revogada não é considerada ativa. Execuções concorrentes do bootstrap são serializadas pela linha da organização, portanto só existe uma concessão `owner` ativa. Com várias concessões ativas, cada uma autoriza sozinha a ação e o idioma, sem cruzar atributos entre concessões; revogadas e expiradas são ignoradas, os idiomas autorizados são a união e a concessão autora é registrada de forma determinística (papel `owner` antes de `admin`, depois menor `id`). Ação que exige idioma sem idioma no recurso é negada.

As rotas administrativas ficam no escopo `/v1/admin`, com `Cache-Control: no-store` inclusive em erros, checagem de sessão e `Origin` permitido em `POST`; rotas equivalentes codificadas passam pelos mesmos guards. O worker bloqueia a operação terminal antes de qualquer efeito, revalida a concessão com `FOR SHARE` e registra a notificação somente após reler a mensagem com `FOR SHARE`, de modo que uma eliminação concorrente não deixe notificação persistida. Falha inesperada na requisição de eliminação responde `500 internal_error`, sem efeito. O limitador de envios continua em memória do processo, com `trustProxy` desligado até a P3. Na P3, repetir o bootstrap com outro e-mail com owner ativo falha fechada (mantendo uma única concessão `owner` ativa), e um CLI de revogação seleciona a concessão por ID, exige confirmação, adquire lock da organização e grava auditoria sem dados pessoais. Na restauração, sessões, verificações, tokens OAuth de `auth.account` e concessões são apagados/revogados; o registro `app.erasure_registry` e o lote cumulativo de eliminações são fundidos na tabela restaurada com sequência acima do maior valor antes do tráfego, aplicando `done`/`pending` (pedidos pendentes diretamente, sem depender dessas concessões, fechando operações pendentes com estado terminal e auditoria, descartando os jobs correspondentes e apagando também o registro de envio) e encerrando como `denied`, sem eliminar, os pedidos negados; tentativas esgotadas ficam `pending`; os que falharam mantêm o motivo e são listados para decisão do owner; o owner só volta por bootstrap explícito. Depois de perda/comprometimento do host, o roteiro revoga primeiro as autorizações do aplicativo no GitHub (Settings → Applications → Authorized OAuth Apps e/ou `DELETE /applications/{client_id}/grant`, com evidência sem gravar tokens) e só depois apaga os tokens locais; trocar o `GITHUB_CLIENT_SECRET` não revoga tokens OAuth já emitidos.

## MCP, agentes e privacidade

- O MCP documental local recebe apenas `docs/`, a identidade da versão e a skill de leitura. Não incluir informações operacionais privadas no manual. Para servidores remotos, OAuth com recurso e escopos próprios. Filtrar descoberta e verificar novamente a chamada.
- Ator de sistema e usuário delegado são identidades distintas. Permissão efetiva é a interseção do delegante, organização, agente, ferramenta e escopos atuais. Nova ferramenta sensível começa desabilitada. Skills são instruções. Ações sensíveis requerem aprovação humana registrada; ações destrutivas/irreversíveis exigem confirmação explícita.
- Validar com Zod no servidor mesmo com validação cliente. Registrar auditoria de ator, organização, ação, revisão e resultado. Sem conteúdo privado, PII, corpos de requisições, credenciais ou prompts nos logs. Configuração privada injetada em runtime; nunca em Git, imagem, exemplos ou cliente.

Testar recurso próprio versus alheio, outra organização com os mesmos IDs lógicos, idioma não concedido, ação revogada e equilíbrio UI/API/MCP. Uma recusa não grava efeito de negócio.
