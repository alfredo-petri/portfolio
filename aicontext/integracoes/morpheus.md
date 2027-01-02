# Morpheus: integração de aparência

O [manual v0.6.0](https://github.com/alfredo-petri/morpheus/blob/v0.6.0/docs/INDEX.md) entrega o leitor documental compartilhado e a skill. Desde a v0.2.0, o núcleo de design resolve padrões e emite variáveis CSS; desde a v0.3.0, a publicação mantém rascunhos e revisões imutáveis, com adaptador PostgreSQL de referência desde a v0.4.0. O [contrato de design](https://github.com/alfredo-petri/morpheus/blob/v0.6.0/docs/design.md) e as [notas da v0.6.0](https://github.com/alfredo-petri/morpheus/blob/v0.6.0/docs/releases.md#060) descrevem a integração e a migração de nomes e schema. O editor visual, renderers, prévia e operações de design pelo MCP continuam planejados.

## Contrato do host

- Fornecer organização, ator, superfície (site ou administração), políticas, componentes disponíveis e persistência de revisões. As duas superfícies têm preferências independentes; o modo pessoal claro/escuro é separado da marca.
- Permitir ajustes avançados dentro das restrições declaradas pelo padrão visual, sem CSS arbitrário. Configuração híbrida inicial no [design system](../design-system.md) e marca e direção de arte na [identidade visual](../identidade-visual.md). Desabilitar controles incompatíveis explicando o motivo, preservar preferências anteriores e restaurá-las ao retornar.
- Oferecer marca, logos, ícones, paletas derivadas, pares tipográficos, espaçamento, raio, densidade, grids, variantes, ordem e visibilidade, efeitos e movimento. Navegação deve acompanhar seções visíveis. Reordenação acessível por teclado.
- Prévia privada com renderer real, sem cache público nem indexação. Conferir dispositivos, idiomas e temas, comparar com o publicado e permitir desfazer, presets e restauração. Validar a configuração resolvida no servidor. Conflito de revisão exige nova comparação; publicação atômica com invalidação de cache da superfície correta.
- Integrar o MCP do Morpheus aos mesmos casos de uso e aprovações. Alterar uma variante disponível não exige build. Novo tipo programável exige implementação e release.

Validar com duas organizações, rascunhos isolados, contraste insuficiente e troca Editorial → Product → Editorial sem perda de conteúdo ou ajustes.
