import type { SiteContent } from "../content/schema.ts"
import type { Locale } from "../i18n/routes.ts"

export interface SocialImage {
  readonly url: string
  readonly alt: string
}

/** The image and its description go together, only in their own language (RX1). */
export const socialImage = (
  images: SiteContent["site"]["shareImage"],
  locale: Locale,
  mediaOrigin: string | undefined
): SocialImage | undefined => {
  const image = images?.[locale]
  return image && mediaOrigin
    ? { url: new URL(image.key, mediaOrigin).href, alt: image.alt }
    : undefined
}

/** JSON for a `<script>` element: a text with `</script>` must not close it. */
export const jsonForScript = (value: unknown): string =>
  JSON.stringify(value).replaceAll("<", "\\u003c")
