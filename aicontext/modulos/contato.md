# Contato

**Aprovado para implementação** na [Spec 003](../../specs/003-api-worker.md): API Fastify e worker. O formulário React isolado, com React Hook Form e o mesmo schema Zod, pertence à spec das páginas públicas.

| Campo | Regra |
| --- | --- |
| `name` | String de 2 a 100 caracteres após `trim` |
| `email` | Endereço de e-mail válido após `trim` |
| `message` | String de 10 a 2.000 caracteres após `trim` |
| `locale` | `en` ou `pt-BR`, obrigatório |

Limites inclusivos. Campos desconhecidos são recusados. O schema é compartilhado entre cliente e servidor; o servidor sempre valida de novo.

## Envio e administração

- `POST /v1/contact-messages` exige `Idempotency-Key` (UUID v4 ou v7). Reenvio equivalente devolve a mesma resposta; payload diferente com a mesma chave devolve `409`. Limite de 5 envios a cada 10 minutos por cliente, em memória do processo, com `429` e `Retry-After`; reenvios com a mesma chave também contam. O endereço do cliente não é gravado nem registrado.
- Sem provedor externo de notificação: o worker só registra que a mensagem foi notificada. A mensagem fica disponível na listagem administrativa para `owner` e `admin`, filtrada pelos idiomas concedidos.
- A eliminação é assíncrona, pedida com confirmação explícita e revalidada na execução. Remove nome, e-mail e mensagem de forma irreversível. Mensagens só são eliminadas manualmente; o registro de idempotência do envio é apagado em 24 horas ou na eliminação.
- Erros devolvem `code` estável em inglês, sem refletir valores enviados; a interface localiza o texto.

## Interface

Durante envio, desabilitar submissão repetida e mostrar progresso. Associar erros a campos; falha de rede ou entrega deve permitir correção ou nova tentativa sem perda do texto, reutilizando a mesma `Idempotency-Key`. Só confirmar o estado efetivamente alcançado. Localizar todas as mensagens. Credenciais e envio pertencem ao servidor. Não registrar dados do remetente nem conteúdo da mensagem na telemetria.

Verificar limites inclusivos, formato inválido, campo extra, erro do adapter, envio repetido, navegação por teclado e confirmação acessível em ambos os idiomas.
