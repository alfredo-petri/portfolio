// Where the tests of the image with test content may go: only to the one that
// scripts/release-test-image.mts has just started. Any other server of the machine is of somebody else.

type Environment = Readonly<Record<string, string | undefined>>

const isolatedImage = (env: Environment): string => {
  const port = env["PORTFOLIO_E2E_NGINX_PORT"] ?? ""
  const address = `https://127.0.0.1:${port}`
  if (
    env["PORTFOLIO_E2E_MODE"] !== "isolated" ||
    !/^[1-9]\d{0,4}$/.test(port) ||
    Number(port) > 65_535 ||
    env["PORTFOLIO_E2E_BASE_URL"] !== address
  ) {
    // Without the values, which may have a password.
    throw new Error(
      "These tests only open the image that `pnpm test:test-image` starts: its isolated mode, its port and its exact address are required"
    )
  }
  return address
}

/**
 * The `baseURL` of a test. Playwright asks for it before it creates the context and the page, so a
 * refusal fails the test, and never skips it, with nothing opened.
 */
export const withIsolatedImage =
  (env: Environment = process.env) =>
  // Playwright reads the names of the fixtures from this pattern, and it needs none.
  // eslint-disable-next-line no-empty-pattern
  async ({}: object, use: (address: string) => Promise<void>): Promise<void> => {
    await use(isolatedImage(env))
  }
