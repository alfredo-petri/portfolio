// The hashes of the content of the site, taken from the commit before a Docker build copies the
// working tree. The build compares them with what it reads (Spec 005, CA-40).
import { execFileSync } from "node:child_process"

import { digestsOf, serializeDigests } from "../apps/web/src/content/origin.ts"

export const checkoutContentSha256 = (root: string): string => {
  const text = (file: string) =>
    execFileSync("git", ["-C", root, "show", `HEAD:apps/web/content/${file}.json`], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    })
  return serializeDigests(
    digestsOf({
      profile: text("profile"),
      experience: text("experience"),
      projects: text("projects"),
      site: text("site"),
    })
  )
}
