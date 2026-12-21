# Using the portfolio

## Local setup

Use Node 26 LTS, Git and pnpm 11.8.0. In your authorized checkout, run `pnpm install --frozen-lockfile` followed by `pnpm dev`. Open `/en` or `/pt-BR` on the development URL. The initial page shows “Alfredo - Portfolio”; the layout follows the system theme. No CMS credentials are required.

## Planned experience

The target site uses English at `/` and Brazilian Portuguese under `/pt-br`. It will offer an introduction, experience, filterable projects, a technical blog and a contact form. Switching languages will use published translations associated with the same item.

The planned administration area separates appearance, content and software releases. Theme changes will use Morphic. Editing a translation, reviewing a generated suggestion and publishing it will be distinct Scriptum actions. These workflows are not available in the prototype.

## Third-party references

See the [Morphic manual](https://github.com/alfredo-petri/morphic/blob/v0.1.0/docs/INDEX.md) and [Scriptum manual](https://github.com/alfredo-petri/scriptum/blob/v0.1.0/docs/INDEX.md) for the exact public contracts of the first documentation releases.
