// The slot containers are described once, by the production Compose file. This module turns a service
// of the rendered file (`docker compose config --format json`) into what the orchestrator gives to
// `docker run`, and refuses any option that it cannot express: a container that silently misses a
// limit, a mount or a network is worse than a refused promotion.
import {
  READY_COMMAND_LABEL,
  slotLabels,
  type DockerEdgeSlotRunSpec,
  type DockerFileMount,
} from "./runtime.mts"
import { SERVICES, SLOTS, type Service, type Slot } from "./state.mts"

type Fields = Readonly<Record<string, unknown>>

export type ComposeModel = {
  readonly services: Readonly<Record<string, Fields>>
  readonly networks?: Readonly<Record<string, Fields>>
}

export const COMPOSE_SERVICES = [
  "web-a",
  "web-b",
  "api-a",
  "api-b",
  "rum-a",
  "rum-b",
  "worker",
] as const

// Compose has a single worker service until its slots are declared.
export const composeServiceOf = (model: ComposeModel, service: Service, slot: Slot): string => {
  const name = `${service}-${slot}`
  return service === "worker" && !model.services[name] ? "worker" : name
}

// Options that `docker run` does not take from here. Dependencies only order `compose up`; the
// orchestrator proves readiness itself, with the command of the healthcheck, instead of asking
// Docker to repeat it.
const NOT_FOR_DOCKER_RUN = ["depends_on", "profiles", "labels"]

export const runSpecFromCompose = (
  model: ComposeModel,
  service: Service,
  slot: Slot
): DockerEdgeSlotRunSpec => {
  const name = composeServiceOf(model, service, slot)
  const refuse = (key: string, reason = "cannot be expressed by the orchestrator"): never => {
    throw new Error(`Compose service ${name}: ${key} ${reason}`)
  }
  const source = model.services[name]
  if (!source) throw new Error(`Compose service ${name}: is not defined`)

  const fields = (key: string, value: unknown, allowed: readonly string[]): Fields => {
    if (value === undefined || value === null) return {}
    if (typeof value !== "object" || Array.isArray(value)) return refuse(key)
    for (const [child, content] of Object.entries(value)) {
      const empty =
        typeof content === "object" && Object.keys((content as object | null) ?? {}).length === 0
      if (!allowed.includes(child) && !empty) refuse(key ? `${key}.${child}` : child)
    }
    return value as Fields
  }
  const text = (key: string, value: unknown): string | undefined => {
    if (value === undefined || value === null) return undefined
    if (typeof value !== "string" && typeof value !== "number") return refuse(key)
    // Compose prints every literal $ as $$.
    return String(value).replaceAll("$$", "$")
  }
  const required = (key: string, value: unknown): string => text(key, value) || refuse(key)
  const list = (key: string, value: unknown): readonly string[] | undefined => {
    if (value === undefined || value === null) return undefined
    if (!Array.isArray(value)) return refuse(key)
    return value.map((entry) => required(key, entry))
  }
  // An empty list clears what the image declares, which `docker run` has no option for.
  const program = (key: string, value: unknown): readonly string[] => {
    const entries = list(key, value)
    return entries?.length === 0 ? refuse(key, "clears the one of the image") : (entries ?? [])
  }
  const flag = (key: string, value: unknown): boolean =>
    value === undefined || typeof value === "boolean" ? value === true : refuse(key)

  const root = fields("", source, [
    ...["image", "user", "working_dir", "entrypoint", "command", "environment", "volumes", "tmpfs"],
    ...["network_mode", "networks", "read_only", "init", "cap_drop", "security_opt", "restart"],
    ...["stop_grace_period", "deploy", "logging", "healthcheck", ...NOT_FOR_DOCKER_RUN],
  ])

  const image = required("image", root.image)
  if (!/@sha256:[0-9a-f]{64}$/.test(image)) refuse("image", "is not pinned by digest")

  const entrypoint = program("entrypoint", root.entrypoint)
  const mounts = ((root.volumes as readonly unknown[] | undefined) ?? []).map(
    (entry): DockerFileMount => {
      const mount = fields("volumes", entry, ["type", "source", "target", "read_only", "bind"])
      if (mount.type !== "bind") refuse("volumes.type")
      const bind = fields("volumes.bind", mount.bind, ["create_host_path"])
      if (bind.create_host_path === true) refuse("volumes.bind.create_host_path")
      return {
        source: required("volumes.source", mount.source),
        target: required("volumes.target", mount.target),
        readOnly: flag("volumes.read_only", mount.read_only),
      }
    }
  )

  const networks = Object.entries(fields("networks", root.networks, [])).map(([key]) =>
    required(`networks.${key}`, model.networks?.[key]?.name)
  )
  const networkMode = text("network_mode", root.network_mode)
  if (networkMode === undefined && networks.length === 0) refuse("networks", "is empty")

  const deploy = fields("deploy", root.deploy, ["resources"])
  const resources = fields("deploy.resources", deploy.resources, ["limits"])
  const limits = fields("deploy.resources.limits", resources.limits, ["cpus", "memory"])
  const cpus = text("deploy.resources.limits.cpus", limits.cpus)
  const memory = text("deploy.resources.limits.memory", limits.memory)

  const logging = fields("logging", root.logging, ["driver", "options"])
  const driver = text("logging.driver", logging.driver)

  const [form, ...test] =
    list(
      "healthcheck.test",
      fields("healthcheck", root.healthcheck, [
        ...["test", "interval", "timeout", "retries", "start_period"],
      ]).test
    ) ?? []
  const readyCommand =
    form === "CMD" ? test : form === "CMD-SHELL" ? ["sh", "-c", ...test] : undefined
  if (!readyCommand?.length) return refuse("healthcheck.test")

  const grace = text("stop_grace_period", root.stop_grace_period)
  const seconds = grace === undefined ? undefined : /^(?:(\d+)m)?(?:(\d+)s)?$/.exec(grace)
  if (seconds === null || grace === "") refuse("stop_grace_period")

  return {
    image,
    readyCommand,
    env: Object.fromEntries(
      Object.entries((root.environment as Fields | undefined) ?? {}).map(([key, value]) => [
        key,
        text(`environment.${key}`, value),
      ])
    ),
    mounts,
    tmpfs: list("tmpfs", root.tmpfs) ?? [],
    network: networkMode === undefined ? networks : [networkMode],
    init: flag("init", root.init),
    readOnly: flag("read_only", root.read_only),
    capDrop: list("cap_drop", root.cap_drop) ?? [],
    securityOpt: list("security_opt", root.security_opt) ?? [],
    // `docker run` takes only the executable as entrypoint; the rest comes before the command.
    ...(entrypoint[0] ? { entrypoint: entrypoint[0] } : {}),
    command: [...entrypoint.slice(1), ...program("command", root.command)],
    ...optional("user", text("user", root.user)),
    ...optional("workdir", text("working_dir", root.working_dir)),
    ...optional("restart", text("restart", root.restart)),
    ...optional("cpus", cpus === undefined ? undefined : Number(cpus)),
    ...optional("memory", memory),
    ...(seconds
      ? { stopTimeoutSeconds: Number(seconds[1] ?? 0) * 60 + Number(seconds[2] ?? 0) }
      : {}),
    ...(driver
      ? {
          logging: {
            driver,
            options: Object.fromEntries(
              Object.entries((logging.options as Fields | undefined) ?? {}).map(([key, value]) => [
                key,
                required(`logging.options.${key}`, value),
              ])
            ),
          },
        }
      : {}),
  }
}

const optional = <K extends string, V>(key: K, value: V | undefined): { readonly [P in K]?: V } =>
  value === undefined ? {} : ({ [key]: value } as { [P in K]: V })

// What the Compose file must change before it and the orchestrator can manage the same containers.
export const slotGaps = (model: ComposeModel): readonly string[] => {
  const gaps = new Set<string>()
  for (const service of SERVICES) {
    for (const slot of SLOTS) {
      const name = composeServiceOf(model, service, slot)
      const { labels, profiles } = model.services[name] ?? {}
      const expected = [
        ...Object.keys(slotLabels("", { service, slot, digest: "", generation: 1 })),
        ...(service === "worker" ? [] : [READY_COMMAND_LABEL]),
      ]
      if (expected.some((label) => !(labels as Fields | undefined)?.[label])) {
        gaps.add(`${name}: has no slot labels`)
      }
      // A service without a profile is started by `docker compose up`, also when its slot is retired.
      if (!(profiles as readonly string[] | undefined)?.length) {
        gaps.add(`${name}: is started by a plain "up"`)
      }
      if (name === service) gaps.add(`${name}: has one service for the slots a and b`)
    }
  }
  return [...gaps]
}
