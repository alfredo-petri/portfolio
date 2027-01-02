# Índice de contexto do Portfolio

Abra os guias **Geral** e apenas os assuntos pertinentes. Caminhos relativos a `aicontext/`. Precedência: constituição → instruções gerais → guias e especificações aprovadas → README. O código comprova o estado atual; uma divergência não revoga a regra aprovada.

## Catálogo

| Quando consultar | Documento | O que contém |
| --- | --- | --- |
| **Geral** | [Constituição](../constitution.md) | Propósito, princípios obrigatórios e emendas |
| **Geral** | [Desenvolvimento](desenvolvimento.md) | DDD, SDD, TDD, pnpm, revisão e entrega |
| Entender o produto e iniciar o protótipo | [README](../README.md) | Estado e comandos |
| Alterar limites, serviços ou modelos | [Arquitetura](arquitetura.md) | Interfaces, processos, dados e eventos |
| Entender escolhas e substituições | [Decisões](decisoes.md) | Motivação e impacto da transição |
| Desenhar interfaces ou alterar componentes | [Design system](design-system.md) | Identidade, tokens, acessibilidade e registro |
| Alterar idioma, URL, conteúdo ou SEO | [Internacionalização](internacionalizacao.md) | Inglês, português, revisão e descoberta |
| Autorizar pessoas, agentes ou MCP | [Segurança](seguranca.md) | Atores, delegação, escopo e auditoria |
| Escolher testes e interpretar resultados | [Testes](testes.md) | Ambientes e critérios verificáveis |
| Preparar máquina, container, domínio, imagens de release e OCI | [Infraestrutura](infraestrutura.md) | VPS, DNS, TLS, Docker, UID/rootfs, descritor/manifesto/OCI, SBOM/scan, operações, orquestração de slots e CLI de operação, backups locais/R2, GFS e recuperação |
| Instrumentar e investigar produção | [Observabilidade](observabilidade.md) | SigNoz, logs, métricas e traces |
| Alterar versões, CI/CD ou notas | [Releases](releases.md) | Changesets, GitHub, GHCR e rollback |
| Integrar editor de aparência | [Morpheus](integracoes/morpheus.md) | Contrato visual, revisões e MCP |
| Integrar conteúdo e IA | [Scriptum](integracoes/scriptum.md) | Contratos editoriais, automação e MCP |
| Configurar mídia ou envio de arquivo | [Storage](integracoes/storage.md) | Cloudflare R2, variáveis e CORS |
| Alterar apresentação, projetos ou blog | [Portfólio](modulos/portfolio.md) | Composição e regras públicas |
| Gerir usuários, agentes ou versões | [Administrativo](modulos/administrativo.md) | Superfícies privadas e fluxos |
| Validar ou enviar mensagens | [Contato](modulos/contato.md) | Schema, entrega e erros |
| Consultar o manual de consumo | [Manual](../docs/INDEX.md) | Conteúdo integral do MCP local |
| Verificar entregas do código | [Changelog](../CHANGELOG.md) | Notas por versão |
| Validar migração e escopo inicial | [Spec 001](../specs/001-foundation.md) | Contratos, tarefas e aceite |
| Migrar a web para Astro (implementada, 0.3.0) | [Spec 002](../specs/002-web-astro.md) | Rotas, redirecionamentos, workspace, CI, Changesets e deploy |
| Implementar API, autorização e worker (implementada no PR #3) | [Spec 003](../specs/003-api-worker.md) | Contato, contratos, plano, decisões e tarefas concluídas |
| Implementar infraestrutura, entrega e operação (aprovada na Round 15, em implementação; P3q cobre R2, GFS, config/ e verificação) | [Spec 004](../specs/004-infraestrutura.md) | Topologia, configuração, deploy, backup local/R2, GFS, telemetria (incluindo RUM no navegador), corte e matriz de testes |
| Construir o site público (aprovada, em implementação) | [Spec 005](../specs/005-site-publico.md) | Páginas, blog, contato, mídia, renderização, SEO, dados e fatias |
| Construir o administrativo (plano aprovado só para P5a–c e P5i.1) | [Spec 006](../specs/006-administrativo.md) | Experiência privada, políticas, contratos, fatias e aceite |
| Expor o MCP remoto (plano aprovado só para P6a–d) | [Spec 007](../specs/007-mcp.md) | Autorização OAuth, consulta da eliminação, borda e provas |
| Registrar conhecimento | [Onde salvar](#onde-salvar) | Classificação |
| Criar ou revisar textos | [Como documentar](#como-documentar) | Manutenção e cadastro |
| Redigir a primeira entrada | [Modelo](#modelo-de-guia) e [exemplos](#exemplos) | Estrutura mínima |

## Onde salvar

Reutilize o guia existente. Só crie um arquivo quando houver conteúdo confirmado que mereça ciclo de manutenção próprio. Caminhos futuros ficam fora do catálogo.

| Informação | Destino |
| --- | --- |
| Uso por terceiros, exemplos, API e migração | `../docs/`, cadastro em `../docs/INDEX.md` |
| Propósito, partes e vocabulário | `arquitetura.md`; glossário próprio se crescer |
| Regras, entradas, saídas, exceções e limites | `modulos/<tema>.md` |
| Interfaces locais com terceiros | `integracoes/<servico>.md`; vincule o contrato oficial sem copiá-lo |
| Regras compartilhadas, comandos e ferramentas | `desenvolvimento.md`, `testes.md` ou guia especializado |
| Dependências | Manifesto e lockfile para versões; justificativa no guia do tema |
| Acesso, políticas e validação | `seguranca.md`, particularidades no módulo |
| Ambientes, operação e checklists | `infraestrutura.md`, `observabilidade.md` ou `releases.md` |
| Decisão histórica | `decisoes.md`; se necessário, `decisoes/<numero>-<tema>.md` |
| Requisitos e plano aprovado | `../specs/<numero>-<tema>.md`, um arquivo por entrega relevante |

## Como documentar

1. Registre somente conhecimento confirmado que ajude uma tarefa futura. Não grave conversas, hipóteses como fatos ou resumos de sessão.
2. Busque por tema e sinônimos. Mantenha a definição canônica e substitua repetições por links. Resolva divergências pela fonte competente ou indique a decisão pendente.
3. Diferencie **implementado**, **aprovado para implementação** e **pendente**. Escreva em português interno e inglês público, com evidências estáveis, nomes em kebab-case sem acentos e exemplos fictícios.
4. Separe orientação vigente de motivação histórica. Ao substituir uma decisão, vincule a sucessora. Não edite artefatos gerados à mão.
5. Não grave configurações privadas, credenciais ou dados de produção. Tudo em `../docs/` é legível pelo MCP.
6. Atualize o índice apropriado, âncoras e referências na mesma entrega. Verifique links relativos, caixa dos nomes e catálogo. Documentação de consumo alterada exige validação MCP.

## Modelo de guia

```md
# Assunto
Consulte quando ...
## Orientação
Regra, condições e exceções.
## Como verificar
Ação e resultado esperado.
## Referências
Links relativos para evidências, testes e guias.
```

## Exemplos

- Novo adapter: crie `integracoes/<nome>.md` e cadastre uma linha `| Ao configurar o serviço | [Nome](integracoes/nome.md) | Uso e falhas |`.
- Mudou o padrão de paginação: mantenha a regra compartilhada em arquitetura, a decisão e alternativas em decisões e apenas as particularidades no módulo.
- Bug corrigido sem mudar a regra: adicione o teste de regressão; se o texto já estiver correto, informe isso sem edição cosmética.
