// The image built with invented content exists only for tests (Spec 005, section 3). The release
// scripts, the Compose validator and the operator CLI refuse it by this one rule. It imports nothing,
// because the CLI runs on the host without dependencies.
export const TEST_CONTENT_IMAGE = "portfolio-web-test-content"
export const CONTENT_LABEL = "io.portfolio.content"
const TITLE_LABEL = "org.opencontainers.image.title"

// The label that marks the image. A release image has no content label at all, so any value counts.
export const testContentMark = (labels: Readonly<Record<string, unknown>>): string | undefined => {
  if (Object.hasOwn(labels, CONTENT_LABEL)) return CONTENT_LABEL
  return labels[TITLE_LABEL] === TEST_CONTENT_IMAGE ? TITLE_LABEL : undefined
}

// The name is only the first barrier: whoever has the image also checks its labels.
export const isTestContentReference = (reference: string): boolean =>
  reference
    .replace(/@.*$/, "")
    .split("/")
    .some((segment) => segment.replace(/:.*$/, "") === TEST_CONTENT_IMAGE)

export type InspectedImage = {
  // What Docker calls RepoDigests: each repository@digest that this image was pulled by.
  readonly digests: readonly string[]
  readonly labels: Readonly<Record<string, unknown>>
}

export const digestOf = (reference: string): string | undefined =>
  /@(sha256:[0-9a-f]{64})$/.exec(reference)?.[1]

// Why the image that Docker found for a pinned reference may not run, if there is a reason. Neither
// the reference nor the service that uses it says what is inside, so both have to match the image.
export const releaseImageProblem = (
  reference: string,
  image: InspectedImage
): string | undefined => {
  if (isTestContentReference(reference)) return "is the image with test content"
  const digest = digestOf(reference)
  if (!digest) return "is not pinned by digest"
  if (!image.digests.some((entry) => digestOf(entry) === digest)) {
    return "does not have the digest of its reference"
  }
  const mark = testContentMark(image.labels)
  return mark ? `has test content (label ${mark})` : undefined
}
