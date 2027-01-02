import { type Locale, LOCALES } from "../i18n/routes.ts"

type Check = (texts: Readonly<Record<Locale, string>>) => readonly Locale[]

/**
 * The files that are not the ones that the configuration checked. Only it knows them, so its plugin
 * (`checkedSeo`, in `seo-origin.ts`) puts another module in the place of this one. Here nobody checked anything,
 * and no file is right.
 */
export const differentSeo: Check = () => LOCALES
