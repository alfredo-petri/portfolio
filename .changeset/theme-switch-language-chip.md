---
"@portfolio/web": minor
---

Replace the theme menu of the Astro pages with a dark mode switch and an Auto button, which replaces the earlier keyboard focus fix of that menu. One press fixes the opposite of the theme on the page, and Auto follows the system again. The saved `theme` value keeps its key and values. Both controls tell their real state to a screen reader before the island hydrates, and in Auto the page already follows the system by then. The first key press also works while the island hydrates, a system change right after choosing Auto is not lost, and blocked storage never stops a choice. Without JavaScript the pages follow the system theme and show no theme control. The language link is now an `EN | PT-BR` chip in a fixed order, where only the other language is a link, named with its code and full name. The header controls and links are at least 44 px in size, and long texts wrap instead of making a 320 px page scroll sideways.
