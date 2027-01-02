# Using the portfolio

## Local setup

Use Node 26 LTS, Git and pnpm 11.8.0. In your authorized checkout, run `pnpm install --frozen-lockfile` followed by `pnpm dev`, then open `http://localhost:4321/` for English or `http://localhost:4321/pt-br` for Brazilian Portuguese. The page shows “Alfredo - Portfolio”. No CMS credentials are required.

## Available now

- **Languages:** English at `/` and Brazilian Portuguese under `/pt-br`. The header shows `EN | PT-BR`, always in this order: your current language is plain text and the other one is a link to the same page. When a page has no translation, the link names the page that it opens instead. It works without JavaScript. The site does not pick a language from your browser settings.
- **Former addresses:** `/en` and `/pt-BR`, with or without a trailing slash, redirect to `/` and `/pt-br` in a single step.
- **Theme:** the site follows your system until you choose. The “Dark mode” switch (“Modo escuro” in Portuguese) changes to the opposite of the theme on the page. A theme that differs from your system is saved in the browser and applied before the page appears, including on the not-found page. Switching back to the theme of your system clears the choice, and the site follows the system again. If the browser blocks storage, the change lasts until you leave the page. Without JavaScript, the page follows the system and shows no switch. Reduced-motion preferences are respected.
- **Keyboard:** the first <kbd>Tab</kbd> shows “Skip to content”. Every control is reachable with a visible focus indicator.
- **Not found:** unknown addresses show a page in both languages with links to each home page.

## Planned experience

The site will offer an introduction, experience, filterable projects, a technical blog and a contact form. Switching languages will use published translations associated with the same item.

The planned administration area separates appearance, content and software releases. Theme changes will use Morpheus. Editing a translation, reviewing a generated suggestion and publishing it will be distinct Scriptum actions. These workflows are not available in the prototype.

## Third-party references

See the [Morpheus manual](https://github.com/alfredo-petri/morpheus/blob/v0.6.0/docs/INDEX.md) and [Scriptum manual](https://github.com/alfredo-petri/scriptum/blob/v0.1.0/docs/INDEX.md) for the exact public contracts of their documentation releases.
