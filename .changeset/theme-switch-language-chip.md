---
"@portfolio/web": minor
---

Give the header of the Astro pages the same controls as the provisional pages.

- **Theme:** a dark mode switch replaces the theme menu. Without a saved choice the page follows the system. The switch saves a theme that differs from the system, and removes the choice when the new theme matches it. The `light`, `dark` and `system` values saved before still apply, and blocked storage never stops a change. The switch tells its real state before the page finishes loading its script, answers the first key press, and reads the choice again when the page returns from the back/forward cache.
- **Language:** the language link is now an `EN | PT-BR` chip in a fixed order, as slim as the switch, where only the other language is a link, named with its code and full name.
- **Header:** both controls stay on the right at every width and come right after the skip link in the keyboard order. The menu, which now includes Home, follows them. Targets are at least 44 px in size, and long texts wrap instead of making a 320 px page scroll sideways.

Without JavaScript the pages follow the system theme and show no switch.
