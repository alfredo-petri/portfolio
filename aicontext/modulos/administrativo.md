# Administrativo

Área planejada em `/admin`, com autenticação, [políticas de acesso](../seguranca.md), idiomas e aparência próprios. A presença de um item no menu não concede acesso.

| Área | Operações e critérios |
| --- | --- |
| Conteúdo | Posts, projetos, experiências, blocos, mídia, categorias, tags, revisão, agendamento, traduções e SEO |
| Comunidade | Contribuidores, comentários, moderação e histórico de decisões |
| Aparência | Configurar, comparar, publicar e restaurar em [Morpheus](../integracoes/morpheus.md) |
| IA | Configurar agentes, modelos, skills, MCPs, memória, orçamentos e execuções em [Scriptum](../integracoes/scriptum.md) |
| Releases | Consultar versão em execução e histórico, data, notas por categoria e idioma, commit, release e implantação. Filtrar por versão. Não confundir a tag mais nova com o digest ativo. |
| Operação | Métricas e custos agregados autorizados, sem segredos ou prompts |

## Contexto da área privada

`GET /v1/admin/context` é a rota da P5a ([Spec 006](../../specs/006-administrativo.md)). Orienta a interface e nunca concede acesso: cada operação é autorizada de novo onde é executada. Ainda não há tela.

- Resposta: `200 { capabilities: [{ action, locales }], expiresAt }`, com o vencimento da sessão em UTC, como estava na fotografia lida. Sem nomes, perfil, tokens ou dados de recurso.
- Ao chegar a resposta, a sessão já pode ter sido renovada ou ter vencido. A tela da P5b precisa descartar a resposta cujo `expiresAt` já passou e ler de novo.
- `contact-message.read` e `contact-message.erase`: `owner` ativo cobre `en` e `pt-BR`; `admin`, a união dos idiomas das concessões ativas. Sem idioma autorizado, a ação não aparece.
- `operation.read`, com `locales: null`: qualquer concessão ativa, e só alcança operações do próprio ator.
- Erros: `401` sem sessão, `400` com qualquer parâmetro de consulta, `403` sem capacidade e `503` quando sessão, concessões ou auditoria falham ou passam do [prazo](../seguranca.md).
- No log do `503`, `commit_unconfirmed` é conservador: só uma recusa do commit com severidade `ERROR` literal é tratada como desfeita. O `pg` expõe a severidade no idioma do servidor; em outro idioma, ou sem resposta, o motivo é `commit_unconfirmed`, mesmo que o PostgreSQL tenha desfeito. Ele nunca indica sucesso: para saber se a auditoria foi gravada, consulte-a pelo trace.

A projeção e o caso de uso ficam em [`packages/access`](../../packages/access/src/read-admin-context.ts); a rota, em [`apps/api/src/access`](../../apps/api/src/access/admin-context-routes.ts). Sessão e auditoria seguem [segurança](../seguranca.md).

## Agente editorial

Usar os agentes rotineiros do Opex como referência funcional, sem depender de sua instalação. Criar, editar, arquivar, restaurar e pausar. Preservar alterações locais durante atualização e indicar a aba com erro. Configurar objetivo, instruções, provedor, modelo, fallback, ferramentas, skills, políticas, limites e agenda. Permitir conversa de teste com a configuração selecionada, execução manual, cancelamento e inspeção de etapas, uso e propostas.

Fluxo de exemplo: pesquisar temas → selecionar fontes → planejar artigo → produzir rascunho → revisar tecnicamente → traduzir → obter aprovação → publicar. Agentes personalizáveis podem automatizar passos autorizados. Habilitação e aprovação de ações sensíveis são decisões distintas.

Verificar que duas abas concorrentes não perdem alterações, que a prévia é privada e que negar a publicação não descarta o rascunho.
