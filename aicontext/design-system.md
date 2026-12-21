# Design system e registro de componentes

## Identidade aprovada

**Hybrid:** Product Engineering na Home e projetos, Technical Editorial em biografia e artigos. Uma identidade de marca com superfícies pública e administrativa independentes. Tipografia, hierarquia e conteúdo têm prioridade. Evitar múltiplos accents, cores locais hardcoded, sombras pesadas, glassmorphism, neumorphism e animação de rolagem intrusiva.

| Elemento | Orientação inicial |
| --- | --- |
| Tipografia | Geist Sans para corpo e títulos; Geist Mono em código e metadados. Corpo base 16px. |
| Cor | Zinc neutro, accent cyan-500 no claro e cyan-400 no escuro. Ajustar o token para texto conforme contraste, por exemplo cyan-700 no claro. |
| Ritmo | Escala de 8px; cards com borda sutil e sem sombra pesada. Bento inicialmente restrito a projetos. |
| Movimento | Transições de cor e opacidade breves, respeitar `prefers-reduced-motion`. |
| Tema | Preferência do sistema por padrão, seleção pessoal claro/escuro. Diferenciar da configuração da marca. |

O protótipo usa [tokens CSS em OKLCH](../src/app/globals.css), [Geist via next/font](../src/app/layout.tsx) e [configuração shadcn](../components.json). São a fonte dos valores implementados. Migrar para [Morphic](integracoes/morphic.md) sem duplicar esses valores em componentes.

No padrão inicial, usar `border border-border bg-card rounded-lg p-4 md:p-6` nos cards, `bg-primary text-primary-foreground hover:bg-primary/90` nos botões e `focus-visible:ring-ring focus-visible:ring-offset-2` no foco. Reservar `prose` do `@tailwindcss/typography` para o corpo do artigo. O [layout localizado](../src/app/[locale]/layout.tsx) seleciona o tema por classe; os componentes consomem tokens sem condicionais por modo.

## Estados e acessibilidade

Usar HTML semântico (`header`, `nav`, `main`, `article`, `aside`, `footer`), teclado, foco visível com `focus-visible:ring-2` e token de anel, nomes acessíveis e `aria-label` só quando necessário. Verificar WCAG 2.2 AA, contraste nos dois temas, leitura em telas pequenas, leitor de tela e zoom. Mínimo 4,5:1 para texto normal e 3:1 para texto grande e indicadores essenciais. Usar `eslint-plugin-jsx-a11y` nas superfícies JSX.

Toda listagem e operação assíncrona acima de 200 ms exige carregamento contextual, erro acionável, vazio descritivo e sucesso perceptível conforme aplicável. Reservar dimensões de imagens e skeletons; limitar hidratação, usar lazy loading fora da área crítica e medir Web Vitals.

## Registro implementado

| Componente | Local e tipo | Responsabilidade e entradas |
| --- | --- | --- |
| ThemeProvider | [compartilhado](../src/components/theme-provider.tsx), cliente | Aplica `next-themes`; `children`, `attribute`, `defaultTheme`, `enableSystem` e demais props do provider |

Registrar cada novo componente na mesma alteração, com tipo, caminho, função, entradas e variantes. Colocar componentes usados por mais de um módulo em `src/components/`; específicos em `src/features/<domínio>/components/` na aplicação correspondente. Layouts de rota permanecem na camada de apresentação.
