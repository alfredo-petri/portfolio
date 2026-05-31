# Design System

## Padrão Visual

**Typographic Minimalism — dark-mode primary**

Portfólio técnico voltado a engenheiros seniores e EMs. Credibilidade técnica transmitida por precisão tipográfica e densidade de informação controlada — não por efeitos visuais.

## Tokens CSS (shadcn/ui convention)

```css
/* Light mode */
--background: 0 0% 98%;           /* zinc-50  */
--foreground: 240 5.9% 10%;       /* zinc-900 */
--card: 0 0% 100%;
--card-foreground: 240 5.9% 10%;
--primary: 189 94% 43%;           /* cyan-500 */
--primary-foreground: 0 0% 100%;
--muted: 240 4.8% 95.9%;          /* zinc-100 */
--muted-foreground: 240 3.8% 46.1%;
--border: 240 5.9% 90%;           /* zinc-200 */
--ring: 189 94% 43%;              /* cyan-500 focus ring */
--radius: 0.5rem;

/* Dark mode */
--background: 240 10% 3.9%;       /* zinc-950 */
--foreground: 0 0% 98%;           /* zinc-50  */
--card: 240 10% 5%;
--card-foreground: 0 0% 98%;
--primary: 187 92% 69%;           /* cyan-400 */
--primary-foreground: 240 10% 3.9%;
--muted: 240 3.7% 15.9%;          /* zinc-800 */
--muted-foreground: 240 5% 64.9%; /* zinc-400 */
--border: 240 3.7% 15.9%;         /* zinc-800 */
--ring: 187 92% 69%;              /* cyan-400 focus ring */
```

## Paleta de referência

| Nome | Light | Dark | Uso |
|------|-------|------|-----|
| Background | zinc-50 `#fafafa` | zinc-950 `#09090b` | Fundo da página |
| Foreground | zinc-900 `#18181b` | zinc-50 `#fafafa` | Texto principal |
| Card | white `#ffffff` | zinc-900/50 | Cards, painéis |
| Border | zinc-200 `#e4e4e7` | zinc-800 `#27272a` | Bordas e divisores |
| Accent (primary) | cyan-500 `#06b6d4` | cyan-400 `#22d3ee` | Links, botões, focus |
| Muted | zinc-100 `#f4f4f5` | zinc-800 `#27272a` | Fundos secundários |
| Muted text | zinc-500 `#71717a` | zinc-400 `#a1a1aa` | Texto secundário |

## Tipografia

| Fonte | Uso | next/font |
|-------|-----|-----------|
| Geist Sans | Corpo, headings, UI | `geist/font/sans` |
| Geist Mono | Código inline, blocos, badges técnicos | `geist/font/mono` |

Escala tipográfica base: 16px (1rem). Blog usa `@tailwindcss/typography` com `prose-zinc dark:prose-invert`.

## Padrões de componentes

**Cards**:
```
border border-border bg-card rounded-lg p-4 md:p-6
```
Sem shadow pesado — flat com borda sutil.

**Botão primário**:
```
bg-primary text-primary-foreground hover:bg-primary/90
focus-visible:ring-2 focus-visible:ring-ring
```

**Focus ring**: `focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2`

**Espaçamento**: 8-point grid — `gap-2` (8px), `gap-4` (16px), `gap-8` (32px), `gap-16` (64px).

**Animações**: `transition-colors duration-200`, `transition-opacity` — sutis, sem scroll-triggered pesados.

## Dark mode

- Provider: `next-themes` com `attribute="class"` e `defaultTheme="system"`
- Root HTML: `<html class="dark">` ou `<html class="light">` por sistema operacional
- Tokens CSS vars mudam automaticamente com a classe — sem condicionais no código

## Regras de consistência

- Accent único: `--primary` / `--ring` — nunca usar outras cores semânticas como accent
- Nunca hardcodar cores — sempre via CSS vars (`text-foreground`, não `text-zinc-900`)
- Cards sem shadow — apenas `border border-border`
- Bento grid apenas na seção de projetos
- Typography `prose` apenas em conteúdo MDX do blog

## Padrões a evitar

| Padrão | Motivo |
|--------|--------|
| Glassmorphism | Sinaliza superficialidade para audiência técnica sênior |
| Neumorphism | Contraste ruim, falha em acessibilidade |
| Shadows pesados (`shadow-xl`) | Incompatível com o padrão flat/minimal |
| Cores hardcoded inline | Quebra o sistema de tokens e dark mode |
| Múltiplos accents | Viola o princípio de accent único |
