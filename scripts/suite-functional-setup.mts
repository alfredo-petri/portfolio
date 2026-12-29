// A functional test starts no process. The division reads the imports of the test and of its helpers;
// this catches the process that only the code under test starts.
import childProcess from "node:child_process"
import { syncBuiltinESMExports } from "node:module"

for (const name of [
  ...(["spawn", "spawnSync", "exec", "execSync"] as const),
  ...(["execFile", "execFileSync", "fork"] as const),
]) {
  Object.assign(childProcess, {
    [name]: (command: unknown) => {
      throw new Error(
        `A functional test started ${String(command)}. It belongs to the project "process" (scripts/suite-projects.mts).`
      )
    },
  })
}
syncBuiltinESMExports()
