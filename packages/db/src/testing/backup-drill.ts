// CI must run the backup drill: without a Docker context the script itself fails there.
export const skipsBackupDrill = (env: NodeJS.ProcessEnv): boolean =>
  !env.PORTFOLIO_DOCKER_CONTEXT && !env.CI

// The output of the script goes to the test report, which CI keeps.
export const redactSecrets = (text: string): string =>
  text
    .replace(/(postgres(?:ql)?:\/\/)[^\s@/]*@/g, "$1***@")
    .replace(/(PASSWORD=)\S+/g, "$1***")
    .replace(/portfolio-[a-z-]+-password-[0-9a-f]+/g, "***")
