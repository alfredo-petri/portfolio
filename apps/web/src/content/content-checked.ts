import type { SiteContent } from "./schema.ts"

type Name = keyof SiteContent
type Check = (texts: Readonly<Record<Name, string>>) => readonly Name[]

/**
 * The files that are not the ones that the configuration checked. Only it knows them, so its plugin
 * (`checkedContent`, in `origin.ts`) puts another module in the place of this one. Here nobody checked anything,
 * and no file is right.
 */
export const differentContent: Check = () => ["profile", "experience", "projects", "site"]
