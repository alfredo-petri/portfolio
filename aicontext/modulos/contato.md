# Contato

**Implementado na P2 ([Spec 003](../../specs/003-api-worker.md)):** API Fastify e worker. O formulário React isolado, com React Hook Form e o mesmo schema Zod, pertence à [Spec 005](../../specs/005-site-publico.md), com aprovação pendente.

| Campo | Regra |
| --- | --- |
| `name` | String de 2 a 100 caracteres após `trim` |
| `email` | Endereço de e-mail válido após `trim` |
| `message` | String de 10 a 2.000 caracteres após `trim` |
| `locale` | `en` ou `pt-BR`, obrigatório |

Limites inclusivos. Campos desconhecidos são recusados. O schema é compartilhado entre cliente e servidor; o servidor sempre valida de novo.

## Envio e administração

- `POST /v1/contact-messages` exige `Idempotency-Key` (UUID v4 ou v7). Enquanto existir o registro, reenvio equivalente devolve a mesma resposta e payload diferente com a mesma chave devolve `409`. Limite de 5 envios a cada 10 minutos por cliente, somando todas as instâncias da API, com `429` e `Retry-After`; reenvios com a mesma chave também contam. O endereço do cliente não é gravado nem registrado: o banco guarda só uma chave derivada dele, apagada até 60 s depois da janela. Se o limite não puder ser conferido, por falha do banco ou falta do endereço do cliente, a resposta é `503 unavailable`, sem efeito. Regras do store em 6.2 da [spec 004](../../specs/004-infraestrutura.md). Falha inesperada na transação de envio responde `503 unavailable` e desfaz mensagem, operação, evento e job.
- Sem provedor externo de notificação: o worker só registra que a mensagem foi notificada. A mensagem fica disponível na listagem administrativa para `owner` e `admin`, filtrada pelos idiomas concedidos. O worker relê a mensagem no banco; se estiver eliminada ou ausente, conclui o job sem notificar nem gravar `contact_notification`. Antes de gravar o registro, revalida a mensagem com `FOR SHARE` na mesma transação do registro e da conclusão do job, então uma eliminação concorrente não deixa notificação persistida.
- A eliminação é assíncrona, pedida com confirmação explícita e revalidada na execução. Remove nome, e-mail e mensagem de forma irreversível. Mensagens só são eliminadas manualmente. O expurgo remove registros de idempotência com mais de 24 horas; a eliminação pode removê-los antes. Depois disso, até um reenvio idêntico com a mesma chave pode criar outra mensagem. Ver [resposta perdida e nova tentativa](../../specs/005-site-publico.md#respostas-do-envio). Falha inesperada na requisição administrativa de eliminação responde `500 internal_error` e desfaz a operação; reenvio e conflito seguem os códigos de idempotência.
- Cada pedido de eliminação tem uma linha em `app.erasure_registry`, sem dado pessoal, gravada na mesma transação: `pending`, depois `done` ou `denied`. Quem esgota as tentativas continua `pending`, com `exhausted_at` na operação, e só um novo pedido confirmado tenta de novo; quem perde o job é enfileirado de novo pelo worker. Regras em 8.1 da [spec 004](../../specs/004-infraestrutura.md).
- Listagem, pedido de eliminação, execução e leitura de operação gravam auditoria com o `trace_id` da requisição ou do job, e o evento `contact.message-erased` leva o `traceparent` do job. As regras estão em [segurança](../seguranca.md). O mesmo ID de mensagem pode existir em duas organizações; pedido e execução afetam somente a organização da operação.
- Erros devolvem `code` estável em inglês, sem refletir valores enviados; a interface localiza o texto.

## Interface

**Formulário da P4:** manter desligado em produção até comprovar leitura das mensagens na tela administrativa e validar o aviso completo no idioma. A rota de listagem sozinha não basta. O aviso informa dados guardados, finalidade, retenção e como pedir eliminação. Sem aviso local, mostrar só canais autorizados; sem canais nem formulário, omitir a página. Ver [RC1–RC8](../../specs/005-site-publico.md#contato).

Durante envio, desabilitar submissão repetida e mostrar progresso. Associar erros a campos; falha de rede ou entrega deve permitir correção ou nova tentativa sem perda do texto, reutilizando a mesma `Idempotency-Key`. Só confirmar o estado efetivamente alcançado. Localizar todas as mensagens. Credenciais e envio pertencem ao servidor. Não registrar dados do remetente nem conteúdo da mensagem na telemetria.

Verificar limites inclusivos, formato inválido, campo extra, erro do adapter, envio repetido, navegação por teclado e confirmação acessível em ambos os idiomas.
