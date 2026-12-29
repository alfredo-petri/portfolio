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
