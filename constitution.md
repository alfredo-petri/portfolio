# Constituição do Portfolio · 2.0.0

**Vigente.** O portfólio e o blog demonstram engenharia a quem avalia o trabalho e a quem mantém o código. A ampliação para publicação multilíngue, administração autenticada e operação própria motiva a [emenda de arquitetura](aicontext/decisoes.md). Os princípios abaixo governam as próximas entregas; não são uma lista de funcionalidades implementadas.

## I. Produto e simplicidade

Leitura pública, administração autenticada. Priorizar utilidade, clareza, qualidade, autonomia editorial e entregas incrementais verificáveis. Evitar infraestrutura, abstrações e dependências sem uso demonstrável. Registrar decisões relevantes e suas consequências.

## II. DDD e contratos

Delimitar contextos, linguagem e invariantes antes de decompor em features. UI apresenta e orquestra; regras pertencem ao domínio e aos casos de uso. Todo repositório, serviço externo e integração tem contrato antes do adapter. Consumir portas, não implementações. Preservar os limites de `PostRepository`, `PostRendererAdapter` e `MediaStorage`. Mudança de contrato requer análise de consumidores, aprovação e plano de compatibilidade.

## III. SDD e TDD

Seguir especificação → contratos → plano → tarefas → implementação. Não iniciar implementação sem spec e plano aprovados. Ambiguidades de domínio ou arquitetura exigem esclarecimento. Começar mudanças de comportamento com teste que falha, implementar o mínimo e refatorar mantendo a suíte verde. Corrigir bugs com teste de regressão.

## IV. Qualidade e reprodutibilidade

TypeScript estrito, código legível, convenções e dependências justificadas conforme [desenvolvimento](aicontext/desenvolvimento.md). Usar exclusivamente pnpm e instalações reproduzíveis. Separar código executável de conteúdo editável. Sites e bibliotecas têm repositórios e versões independentes.

## V. Segurança e privacidade

Validar entradas no servidor com Zod. Nunca versionar segredos nem registrar dados pessoais em logs. Menor privilégio, isolamento organizacional e autorização da ação sobre o recurso na execução. Valem as mesmas políticas para pessoa, agente, API, worker e MCP. Aprovação humana para ações sensíveis e confirmação explícita para operações destrutivas ou irreversíveis. Auditar decisões.

## VI. Idiomas, acessibilidade e desempenho

Inglês padrão, português brasileiro secundário desde a origem do conteúdo. Respeitar preferências do usuário e WCAG 2.2 AA nas duas superfícies. Oferecer HTML semântico, teclado, foco e estados de carregamento, erro, vazio e sucesso. Limitar JavaScript, evitar deslocamentos de layout e medir desempenho real.

## VII. Observabilidade e operação

Instrumentar serviços na primeira entrega executável. Correlacionar logs estruturados, métricas e traces com a versão implantada, preservando privacidade. Incluir monitoramento de filas e custos dos agentes. Exigir healthcheck, reversão, backup e restauração verificáveis.

## VIII. Testes e entrega

Regras, hooks e utilitários têm testes unitários. UI crítica exige teste de componente, integrações têm testes de contrato e fluxos críticos usam navegador real. Não testar por contagem. Pre-commit verifica staged; pre-push valida tipos e testes rápidos; a CI de produto exige build e E2E. Cada implementação entregue incrementa SemVer e tem notas. Promover a imagem validada sem reconstruí-la.

## IX. Conhecimento e governança

Manter guias, registro de componentes, contratos e exemplos na mesma entrega. O manual de consumo precisa de 100% de cobertura de leitura pelo MCP da versão. A documentação não concede acesso a operações. Esta constituição prevalece sobre as demais orientações do projeto; emendas dependem de decisão explícita do proprietário e registro prévio de motivo e impacto.
