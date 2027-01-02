// The image with test content in the CI (Spec 005, CA-40): `prepare` receives the other images of the
// stack from the job that built them and builds this one from the same checkout and descriptor.
// Without a command, it is what the suite starts: Playwright against that image, only isolated.
import { writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"

import { buildReleaseImages } from "../infra/compose/test/helpers/fixture.mts"
import { testContentMark, TEST_CONTENT_IMAGE } from "../infra/deploy/image-content.mts"
import { dockerJson, uniqueName } from "../infra/docker/test/helpers/containers.mts"
import { readProducer } from "./measurement.mts"
import { parseOptions } from "./release-descriptor.mts"
import { runPlaywright, runStage } from "./release-e2e.mts"
import { runReleaseLifecycle } from "./release-e2e-lifecycle.mts"
import {
  createReleaseStack,
  type ImageState,
  type ReleaseStack,
  ROOT,
} from "./release-e2e-stack.mts"
import { receiveTransfer, TransferError } from "./release-transfer.mts"

export type TestImageState = ImageState & {
  // Where the other images came from, for the measurement of this one.
  transfer: { sha256: string; realSha256: string }
}

const buildImage = (descriptorText: string): string => {
  const tag = `${TEST_CONTENT_IMAGE}:${uniqueName("measure")}`
  buildReleaseImages(
    { [TEST_CONTENT_IMAGE]: tag },
    {
      testContent: join(ROOT, "apps/web/test/content"),
      testSeo: join(ROOT, "apps/web/test/seo"),
      descriptorText,
    }
  )
  const [built] = dockerJson<{ Id: string; Config: { Labels?: Record<string, string> } }[]>([
    "image",
    "inspect",
    tag,
  ])
  if (!built || !testContentMark(built.Config.Labels ?? {})) {
    throw new Error("the built image does not have the mark of the test content")
  }
  return built.Id
}

export const prepare = async (
  args: ReadonlyMap<string, string>,
  {
    producer = readProducer,
    receive = receiveTransfer,
    build = buildImage,
    write = writeFileSync,
  } = {}
): Promise<void> => {
  const required = (name: string): string => {
    const value = args.get(name)
    if (!value) throw new Error(`--${name} is required`)
    return value
  }
  // All of them before anything is loaded or built.
  const sha256 = required("sha256")
  const directory = resolve(required("transfer"))
  const attempt = required("attempt")
  const statePath = resolve(required("state"))
  const { state, descriptorText, realSha256 } = await receive({
    directory,
    sha256,
    attempt,
    current: producer(),
  })
  const web = build(descriptorText)
  const prepared: TestImageState = {
    ...state,
    images: { ...state.images, web },
    transfer: { sha256, realSha256 },
  }
  write(statePath, `${JSON.stringify(prepared, null, 2)}\n`)
}

export const runTestImageE2E = async ({
  createStack = (onCreate) => createReleaseStack(onCreate, "isolated"),
}: {
  createStack?: (onCreate: (stack: ReleaseStack) => void) => Promise<ReleaseStack>
} = {}): Promise<void> => {
  await runReleaseLifecycle({
    createStack,
    run: async (stack, signal) => {
      const reference = await runStage(signal, () => stack.fetchReferenceHtml())
      const referencePath = join(stack.root, "reference-html.json")
      writeFileSync(referencePath, `${JSON.stringify(reference, null, 2)}\n`)
      const config = ["--config", "playwright.content.config.ts"]
      await runPlaywright(stack, "isolated", referencePath, config, signal)
    },
  })
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const [command, ...rest] = process.argv.slice(2)
  if (command === undefined) await runTestImageE2E()
  else if (command === "prepare") {
    try {
      await prepare(parseOptions(rest, ["transfer", "sha256", "attempt", "state"]))
    } catch (error) {
      // Any other error is of this job, and is told whole.
      if (!(error instanceof TransferError)) throw error
      process.stderr.write(`${error.message}\n`)
      process.exitCode = 1
    }
  } else throw new Error(`unknown option ${command}`)
}
