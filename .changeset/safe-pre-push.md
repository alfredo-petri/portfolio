---
"@portfolio/web": patch
---

Limit the tests of the pre-push hook to the ones reviewed as safe for the machine that pushes, which can be a server in production. The hook used to choose by duration alone, so a fast test could open a server or a socket, start a process or send a signal there. It now takes only the tests listed in `scripts/suite-push.mts`, and leaves a listed one to the CI when anything that it imports loads a module that was not reviewed or uses the network, a worker or a signal. A new test stays out until it is reviewed, and the output gives the reason for each test left out. Type checking, the positive measured durations, the budget of 10 seconds and the complete suite of the CI do not change, and `pnpm test:changed --quick` follows the same choice.

Only the `functional` project runs before a push. The pages and the components stay in the CI, because a click on a link makes happy-dom use the network, and the pages load Astro and the plugins of their styles. A test also stays there when it names its own environment, or when it reaches a style, JSX, a package of the workspace, an import that can mean two files, a mock, `import.meta.glob` or any other form that the check does not understand. So does a test with a file of its own in `__snapshots__`, even one that Git ignores, because Vitest runs it as code before the test.

In the push, Vitest gets a configuration with that project alone and the exact paths of the approved tests, so it loads neither the Astro configuration, nor one of PostCSS, nor a file whose name only contains one of them. The push fails before the first test when `setupFiles` is not the reviewed one or when there is a `globalSetup`, and its output no longer suggests a command to run here what it left to the CI or what failed.

The choice reads nothing through a symbolic link or outside the repository, and a test that reaches one, or that loads another test, stays in the CI. The test of the hook with the real Vitest runs only in the Product CI, which refuses a run without it; a local `run --report` or `job` leaves it out and says so.
