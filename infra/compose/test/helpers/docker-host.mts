// A disposable machine with a real systemd and a Docker engine of its own, which has the versioned units,
// scripts and Compose file, PostgreSQL 18 and stand-ins of the product that only answer their healthchecks.
// Its images come by digest from a registry that is inside it. Nothing of the host is touched.
import assert from "node:assert/strict"
import { cpSync, mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import { REGISTRY_IMAGE } from "../../../docker/test/helpers/containers.mts"
import { PRODUCT_SERVICES } from "../../../systemd/validate.mts"
import { FIXTURE_ENV, productionCompose, ROOT } from "./compose.mts"
import { docker, waitFor } from "./fixture.mts"
import { SystemdMachine } from "./systemd-machine.mts"

const NODE_IMAGE = String(productionCompose().services["signoz-retention"]?.image)
const POSTGRES_SOURCE = String(productionCompose().services.postgres?.image)
export const ORIGIN = "portfolio_postgres-data"
export const CONTEXT = "default"
const REGISTRY = "127.0.0.1:5000"
export const POSTGRES_IMAGE = "postgres-under-test:18"
export const PREPARED = "portfolio-prepared"
// The images that the operator may name, by repository, with the labels of each one.
const PRODUCT_IMAGES = {
  "portfolio-stand-in": ["org.opencontainers.image.title=portfolio"],
  "portfolio-next": ["org.opencontainers.image.title=portfolio-next"],
  "portfolio-marked": ["io.portfolio.content=test"],
  "portfolio-empty-mark": ["io.portfolio.content="],
  "portfolio-title": ["org.opencontainers.image.title=portfolio-web-test-content"],
  "portfolio-web-test-content": ["note=only the name"],
  "portfolio-absent": ["note=never pulled again"],
  [PREPARED]: ["note=only prepare pulls this"],
} as const
export type ProductImage = keyof typeof PRODUCT_IMAGES

const PRODUCT = `
import { rmSync } from "node:fs"
import http from "node:http"
const env = process.env
const path = env.API_SOCKET_PATH ?? env.WEB_SOCKET_PATH ?? env.RUM_GATEWAY_SOCKET_PATH
if (path) rmSync(path, { force: true })
http.createServer((_request, response) => response.end()).listen(path ?? Number(env.WORKER_HEALTH_PORT))
process.on("SIGTERM", () => process.exit(0))
`

export const composeArgs = `compose --project-name portfolio --project-directory /opt/portfolio \
  --env-file /etc/portfolio/portfolio.env \
  -f /opt/portfolio/infra/compose/compose.production.yml`
export const compose = `docker --context ${CONTEXT} ${composeArgs}`
export const releaseImages = "sh /opt/portfolio/infra/compose/release-images.sh"
export const GUARD = "/opt/portfolio/infra/compose/start-guard.py"
export const RECORD = "/var/lib/portfolio/start-guard/attempt.json"
export const productGuard = (mode: "prepare" | "check" | "up") =>
  `${releaseImages} ${mode} /usr/bin/docker --context ${CONTEXT} ${composeArgs} -- ${PRODUCT_SERVICES.join(" ")}`
export const prepare = `${productGuard("prepare")} && echo pronto`

export class DockerHost extends SystemdMachine {
  // References by digest published by the fixture, including images absent from the local store.
  private readonly published = new Map<string, string>()
  private registryProbe = 0

  constructor() {
    super("docker-host", "docker-host", ["--privileged"])
  }

  install(others: readonly string[] = []): void {
    const { tree } = this
    for (const name of [
      "compose.production.yml",
      "release-images.sh",
      "start-guard.py",
      "frozen-config.py",
      "postgres-volume.sh",
      "postgres-lock.sh",
    ]) {
      cpSync(join(ROOT, "infra/compose", name), join(tree, "opt/portfolio/infra/compose", name))
    }
    for (const name of ["portfolio.service", "portfolio-firewall.service", ...others]) {
      cpSync(join(ROOT, "infra/systemd", name), join(tree, "etc/systemd/system", name))
    }
    const tmpfiles = "etc/tmpfiles.d/portfolio.conf"
    cpSync(join(ROOT, "infra/tmpfiles.d/portfolio.conf"), join(tree, tmpfiles))
    this.write("etc/portfolio/firewall/portfolio.nft", "")
    this.write("usr/sbin/nft", "#!/bin/sh\n", 0o755)
    this.write(
      "etc/systemd/system/docker.service",
      `[Service]
Type=notify
ExecStart=/usr/bin/dockerd
Delegate=yes
KillMode=process
[Install]
WantedBy=multi-user.target
`
    )

    const context = join(this.directory, "product")
    mkdirSync(context)
    writeFileSync(join(context, "product.mjs"), PRODUCT)
    writeFileSync(
      join(context, "Dockerfile"),
      `FROM ${NODE_IMAGE}\nCOPY product.mjs /product.mjs\nCMD ["node", "/product.mjs"]\n`
    )
    const tags = Object.entries(PRODUCT_IMAGES).map(([repository, labels]) => {
      const tag = `${this.name}-${repository}`
      const options = labels.flatMap((label) => ["--label", label])
      docker(["build", "--quiet", "--tag", tag, ...options, context], { timeout: 300_000 })
      return tag
    })
    docker(["pull", "--quiet", REGISTRY_IMAGE], { timeout: 300_000 })
    docker(["tag", REGISTRY_IMAGE, `${this.name}-registry`])
    docker(["pull", "--quiet", POSTGRES_SOURCE], { timeout: 300_000 })
    docker(["tag", POSTGRES_SOURCE, `${this.name}-postgres`])
    const archive = join(this.tree, "root/images.tar")
    mkdirSync(join(archive, ".."), { recursive: true })
    tags.push(`${this.name}-registry`, `${this.name}-postgres`)
    docker(["save", "--output", archive, ...tags])
    this.copyTree()
    this.run(`
chown -R root:root /etc/systemd /etc/portfolio /opt /usr/sbin/nft
systemd-tmpfiles --create /etc/tmpfiles.d/portfolio.conf
systemctl daemon-reload
systemctl enable docker.service portfolio-firewall.service
systemctl start docker.service portfolio-firewall.service
docker load --quiet --input /root/images.tar
docker tag ${this.name}-postgres ${POSTGRES_IMAGE}
rm /root/images.tar
docker run --detach --name registry --network host --env REGISTRY_LOG_ACCESSLOG_DISABLED=false ${this.name}-registry
until docker pull ${REGISTRY}/none 2>&1 | grep -q 'not found\\|unknown'; do sleep 1; done`)
    for (const repository of [...Object.keys(PRODUCT_IMAGES), "postgres"]) {
      const reference = `${REGISTRY}/${repository}`
      const { stdout } = this.run(`
docker tag ${this.name}-${repository} ${reference}:pushed
docker push ${reference}:pushed`)
      const digest = /digest: (sha256:[0-9a-f]{64})/.exec(stdout)?.[1]
      assert.ok(digest, "the push tells the digest")
      this.run(`docker rmi ${reference}:pushed ${this.name}-${repository}`)
      this.published.set(repository, `${reference}@${digest}`)
      if (repository !== PREPARED) this.pull(repository)
    }
    this.run(`docker rmi --force ${this.reference("portfolio-absent")}`)
    this.configure({})
  }

  // The first installation of the guide, with a mark that tells this database from any other one.
  createDatabase(): void {
    this.run(`
docker --context ${CONTEXT} volume create ${ORIGIN}
${compose} up --detach --wait postgres`)
    this.sql("create table marker as select 'origin' as name;")
  }

  // Puts something of the test before the client of the host, until the real one is back.
  replaceClient(cases: string, last = 'exec $real "$@"'): void {
    this.run(`
[ -e /usr/bin/docker.real ] || cp /usr/bin/docker /usr/bin/docker.real
cat > /usr/bin/docker.next <<'FILE'
#!/bin/sh
real=/usr/bin/docker.real
case " $* " in
${cases}
esac
${last}
FILE
chmod 755 /usr/bin/docker.next
mv /usr/bin/docker.next /usr/bin/docker`)
  }

  restoreClient(): void {
    this.run("mv /usr/bin/docker.real /usr/bin/docker")
  }

  reference(repository: string): string {
    const reference = this.published.get(repository)
    assert.ok(reference, repository)
    return reference
  }

  pull(repository: string): void {
    this.run(`docker pull --quiet ${this.reference(repository)}`)
  }

  manifest(repository: string): string {
    const reference = this.reference(repository)
    return `/v2/${repository}/manifests/${reference.slice(reference.indexOf("@") + 1)}`
  }

  // The paths of the requests in the log of the registry, which stays in the machine: with every push of
  // the fixture, it is long. `seen` tells its size and the form of its last line, and none of its words.
  private registryLog(): { paths: string[]; seen: string } {
    const [size = "", form = "", ...requests] = this.run(
      `
docker logs registry > /root/registry.log 2>&1
wc -lc < /root/registry.log
printf '<%s>\\n' "$(tail -n 1 /root/registry.log | sed -E 's/[[:alpha:]]+/a/g; s/[0-9]+/9/g' | cut -c 1-200)"
grep -aoE '"[A-Z]+ /v2[^ "]* HTTP/[0-9.]+"' /root/registry.log || :`
    ).stdout.split("\n")
    return {
      paths: requests.map((request) => decodeURIComponent(request.split(" ")[1] ?? "")),
      seen: `${size.trim().replace(/\s+/, " lines and ")} bytes, ${requests.length} requests, the last line like ${form}`,
    }
  }

  // What a pull of this image may ask for, and nothing else: its own digest, the manifests that its index
  // names, and the tag where a registry without the API of referrers keeps what refers to one of them.
  manifestsOf(repository: string): string[] {
    const own = this.manifest(repository)
    const types = ["oci.image.index.v1", "oci.image.manifest.v1"].map(
      (type) => `application/vnd.${type}+json`
    )
    const { stdout } = this.run(
      `node -e 'fetch("http://${REGISTRY}${own}", { headers: { accept: "${types.join(", ")}" } }).then(async (r) => {
  if (!r.ok) throw new Error(String(r.status))
  for (const { digest } of (await r.json()).manifests ?? []) console.log(digest)
})'`
    )
    const children = stdout.split("\n").filter((line) => line !== "")
    for (const digest of children) assert.match(digest, /^sha256:[0-9a-f]{64}$/)
    const base = own.slice(0, own.lastIndexOf("/") + 1)
    return [own.slice(base.length), ...children].flatMap((digest) => [
      `${base}${digest}`,
      `${base}${digest.replace(":", "-")}`,
    ])
  }

  async registryRequests(use: () => void): Promise<string[]> {
    // Bracket the test with real requests to the same server so startup traffic is excluded and
    // broken access logging cannot make a negative assertion pass.
    const checkpoint = async () => {
      const marker = `/v2/portfolio-traffic-probe/manifests/${++this.registryProbe}`
      this.run(
        `node -e 'fetch("http://${REGISTRY}${marker}").then(r => { if (r.status !== 404) process.exitCode = 1 })'`
      )
      let seen = "no reading that ended"
      const requests = await waitFor(
        () => {
          const log = this.registryLog()
          seen = log.seen
          return log.paths.includes(marker) ? log.paths : undefined
        },
        10_000,
        `registry access log for ${marker}`
      ).catch((error: unknown) => {
        throw new Error(`${(error as Error).message}, which has ${seen}`)
      })
      return { marker, requests }
    }
    const { marker: before } = await checkpoint()
    use()
    const { marker: after, requests } = await checkpoint()
    const from = requests.indexOf(before)
    const to = requests.indexOf(after)
    assert.ok(from >= 0 && from < to, "both requests were logged in order")
    return requests.slice(from + 1, to)
  }

  // Every container with its image and its start, so one that was replaced or restarted differs.
  containers(): string {
    return this.run(
      "docker ps --all --quiet --no-trunc | xargs --no-run-if-empty docker inspect --format '{{.Id}} {{.Image}} {{.State.StartedAt}} {{.State.Status}}' | sort"
    ).stdout
  }

  private environment(changes: Record<string, string>): string {
    const images = Object.fromEntries(
      Object.keys(FIXTURE_ENV)
        .filter((name) => /^PORTFOLIO_\w+_IMAGE$/.test(name))
        .map((name) => [name, this.reference("portfolio-stand-in")])
    )
    const values = {
      ...FIXTURE_ENV,
      ...images,
      PORTFOLIO_POSTGRES_IMAGE: this.reference("postgres"),
      ...changes,
    }
    return Object.entries(values)
      .map(([name, value]) => `${name}=${value}\n`)
      .join("")
  }

  // The file of the operator.
  configure(changes: Record<string, string>): void {
    this.run(`umask 077
cat > /etc/portfolio/portfolio.env <<'FILE'\n${this.environment(changes)}FILE`)
  }

  sql(statement: string, container = this.postgres()): string {
    return this.run(`docker exec --interactive ${container} sh -c '
      PGPASSWORD=$POSTGRES_PASSWORD psql -h 127.0.0.1 -U postgres -d portfolio -At -v ON_ERROR_STOP=1' <<'SQL'
${statement}
SQL`).stdout
  }

  // The test writes in each database which one it is.
  database(): string {
    return this.sql("select name from marker;")
  }

  postgres(): string {
    return this.run("docker ps --all --quiet --filter label=com.docker.compose.service=postgres")
      .stdout
  }

  // Differs when the container was replaced, stopped or started again.
  state(container: string): string {
    const format = "{{.Id}} {{.State.StartedAt}} {{.State.Status}}"
    return this.run(`docker inspect --format '${format}' ${container}`).stdout
  }

  // Each service of the product with its state.
  product(): string[] {
    return this.run(
      `docker ps --all --filter label=com.docker.compose.project=portfolio --format '{{.Label "com.docker.compose.service"}} {{.State}}'`
    )
      .stdout.split("\n")
      .sort()
  }

  volumes(): string {
    return this.run("docker volume ls --quiet | sort").stdout
  }

  // Whether the last start waits for the operator, and so no other one goes on.
  isPending(): boolean {
    return this.run(`test -e ${RECORD}`, true).status === 0
  }

  // What the operator does after a start that was not confirmed. When Docker may still have a request, it
  // needs another boot, which a container does not have: only for the command, its identifier is another one.
  reconcile(otherBoot = false): void {
    const command = `/usr/bin/python3 -I -B ${GUARD} reconcile "$attempt"`
    const boot = "/proc/sys/kernel/random/boot_id"
    this.run(`
attempt=$(/usr/bin/python3 -I -B ${GUARD} status | sed -n 's/^attempt: //p')
${
  otherBoot
    ? `! ${command} 2>/dev/null
echo 0a1b2c3d-0000-4000-8000-00000000000a > /root/boot_id
mount --bind /root/boot_id ${boot}
${command} && status=0 || status=$?
umount ${boot}
rm /root/boot_id
[ "$status" -eq 0 ]`
    : command
}`)
    assert.equal(this.isPending(), false)
  }

  usersOf(volume: string): string {
    return this.run(`docker ps --all --quiet --filter volume=${volume}`).stdout
  }

  async reboot(): Promise<void> {
    docker(["restart", "--time", "120", this.name], { timeout: 180_000 })
    await this.booted()
  }

  async powerCut(): Promise<void> {
    docker(["kill", this.name])
    docker(["start", this.name])
    await this.booted()
  }

  override remove(): void {
    super.remove()
    const images = [...Object.keys(PRODUCT_IMAGES), "registry", "postgres"]
    docker(["rmi", "--force", ...images.map((name) => `${this.name}-${name}`)], {
      allowFailure: true,
    })
  }
}

export const ALL_RUNNING = PRODUCT_SERVICES.map((service) => `${service} running`).sort()
