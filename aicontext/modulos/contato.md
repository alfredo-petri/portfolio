# Contato

**Planejado:** formulário React isolado com React Hook Form e Zod. A API Fastify valida novamente no servidor. Definir endpoint, estratégia de limite de envio e provedor na spec antes de integrar.

| Campo | Regra |
| --- | --- |
| `name` | String de 2 a 100 caracteres |
| `email` | Endereço de e-mail válido |
| `message` | String de 10 a 2.000 caracteres |

Durante envio, desabilitar submissão repetida e mostrar progresso. Associar erros a campos; falha de rede ou entrega deve permitir correção ou nova tentativa sem perda do texto. Só confirmar o estado efetivamente alcançado. Localizar todas as mensagens. Credenciais e envio pertencem ao servidor. Não registrar dados do remetente nem conteúdo da mensagem na telemetria.

Verificar limites inclusivos, formato inválido, erro do adapter, envio repetido, navegação por teclado e confirmação acessível em ambos os idiomas.
