// The root tooling tsconfig has no workspace dependency on vitest, but the root Vitest setup
// fixture runs inside the workspace and therefore imports the real vitest module at execution.
declare module "vitest" {
  export const expect: {
    getState: () => { testPath?: unknown; environment?: unknown }
  }
}
