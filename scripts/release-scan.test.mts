import assert from "node:assert/strict"
import { describe, it } from "node:test"

import { scanImage, trivyImageArguments } from "./release-scan.mts"

const TRIVY_IMAGE =
  "aquasec/trivy:0.77.0@sha256:6c905f47039ccead7e05e9c452b9a880e02d5a410d7eb6b70fa71fd9f7f54a36"
const IMAGE_ID = `sha256:${"c".repeat(64)}`

describe("pinned vulnerability scan (T03)", () => {
  it("uses the fixed Trivy digest and fails closed on HIGH/CRITICAL fixable findings", async () => {
    const imageArgs = trivyImageArguments(IMAGE_ID, "/cache")
    assert.deepEqual(imageArgs, [
      "image",
      "--image-src",
      "docker",
      "--cache-dir",
      "/cache",
      "--severity",
      "HIGH,CRITICAL",
      "--ignore-unfixed",
      "--exit-code",
      "1",
      "--no-progress",
      "--scanners",
      "vuln",
      IMAGE_ID,
    ])
    const calls: string[][] = []
    const outputs = await scanImage({
      imageRef: IMAGE_ID,
      cacheDir: "/cache",
      socketPath: "/run/user/1000/docker.sock",
      run: (args) => {
        calls.push([...args])
        return { status: 0, stdout: "Total: 0 (HIGH: 0, CRITICAL: 0)\n", stderr: "" }
      },
    })
    assert.equal(outputs.length, 1)
    const call = calls[0]
    assert.ok(call)
    assert.ok(call.includes(TRIVY_IMAGE))
    assert.deepEqual(call.slice(-imageArgs.length), imageArgs)
    assert.ok(call.includes("/run/user/1000/docker.sock:/var/run/docker.sock"))
    assert.ok(call.includes("/cache:/cache"))

    await assert.rejects(
      () =>
        scanImage({
          imageRef: IMAGE_ID,
          cacheDir: "/cache",
          socketPath: "/run/user/1000/docker.sock",
          run: () => ({
            status: 1,
            stdout: "Total: 2 (HIGH: 2, CRITICAL: 0)\nCVE-2026-0001\n",
            stderr: "",
          }),
        }),
      /vulnerability scan failed for/
    )
    // A non-image failure (e.g. daemon unavailable) also fails closed, never silently passes.
    await assert.rejects(
      () =>
        scanImage({
          imageRef: IMAGE_ID,
          cacheDir: "/cache",
          socketPath: "/run/user/1000/docker.sock",
          run: () => ({ status: 125, stdout: "", stderr: "Cannot connect" }),
        }),
      /vulnerability scan failed for/
    )
  })
})
