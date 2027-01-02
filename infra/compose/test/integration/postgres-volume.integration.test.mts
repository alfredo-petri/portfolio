// The database that the host chose, after a restoration too (Spec 004, 8.2, T41, T44): the versioned
// portfolio.service, Compose file and volume check under a real systemd and a Docker engine of their
// own, with PostgreSQL 18, reboots and a power cut. API, worker, web and RUM gateway are stand-ins
// that only answer their healthchecks. The registry inside the machine observes preparation by digest
// and is removed before another start: no start or reload may download anything (Spec 004, T45).
import assert from "node:assert/strict"
import { cpSync, mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { describe, it } from "node:test"
import { isDeepStrictEqual } from "node:util"

import { REGISTRY_IMAGE } from "../../../docker/test/helpers/containers.mts"
import { PRODUCT_SERVICES } from "../../../systemd/validate.mts"
import { FIXTURE_ENV, productionCompose, ROOT, type RenderedCompose } from "../helpers/compose.mts"
import { docker, waitFor } from "../helpers/fixture.mts"
import { SystemdMachine } from "../helpers/systemd-machine.mts"

const ORIGIN = "portfolio_postgres-data"
const RESTORED = "portfolio-restored"
const CONTEXT = "default"
const REGISTRY = "127.0.0.1:5000"
const POSTGRES_IMAGE = "postgres-under-test:18"
const PREPARED = "portfolio-prepared"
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
type ProductImage = keyof typeof PRODUCT_IMAGES

const PRODUCT = `
import { rmSync } from "node:fs"
import http from "node:http"
const env = process.env
const path = env.API_SOCKET_PATH ?? env.WEB_SOCKET_PATH ?? env.RUM_GATEWAY_SOCKET_PATH
if (path) rmSync(path, { force: true })
http.createServer((_request, response) => response.end()).listen(path ?? Number(env.WORKER_HEALTH_PORT))
process.on("SIGTERM", () => process.exit(0))
`

const composeArgs = `compose --project-name portfolio --project-directory /opt/portfolio \
  --env-file /etc/portfolio/portfolio.env \
  -f /opt/portfolio/infra/compose/compose.production.yml`
const compose = `docker --context ${CONTEXT} ${composeArgs}`
const releaseImages = "sh /opt/portfolio/infra/compose/release-images.sh"
const GUARD = "/opt/portfolio/infra/compose/start-guard.py"
const RECORD = "/var/lib/portfolio/start-guard/attempt.json"
const productGuard = (mode: "prepare" | "check" | "up") =>
  `${releaseImages} ${mode} /usr/bin/docker --context ${CONTEXT} ${composeArgs} -- ${PRODUCT_SERVICES.join(" ")}`
const prepare = `${productGuard("prepare")} && echo pronto`

class DockerHost extends SystemdMachine {
  // References by digest published by the fixture, including images absent from the local store.
  private readonly published = new Map<string, string>()
  private registryProbe = 0

  constructor() {
    super("docker-host", "docker-host", ["--privileged"])
  }

  install(): void {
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
    for (const name of ["portfolio.service", "portfolio-firewall.service"]) {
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

const ALL_RUNNING = PRODUCT_SERVICES.map((service) => `${service} running`).sort()
const NODE_IMAGE = String(productionCompose().services["signoz-retention"]?.image)
const POSTGRES_SOURCE = String(productionCompose().services.postgres?.image)

describe("active PostgreSQL volume (T41, T44)", { timeout: 1_200_000 }, () => {
  it("starts the database that the host chose and never another one", async (t) => {
    const host = new DockerHost()
    t.after(() => host.remove())
    await host.start()
    host.install()
    // The machine has an engine of its own, and what follows is proved only for it (Spec 004, T45).
    const versions = host.run(`
docker version --format 'client {{.Client.Version}}, engine {{.Server.Version}}'
docker compose version --short
/usr/bin/python3 --version`).stdout
    t.diagnostic(`versions of the machine: ${versions.replaceAll("\n", ", ")}`)

    const problems: readonly (readonly [ProductImage, string])[] = [
      ["portfolio-marked", "has test content (label io.portfolio.content)"],
      ["portfolio-empty-mark", "has test content (label io.portfolio.content)"],
      ["portfolio-title", "has test content (label org.opencontainers.image.title)"],
      ["portfolio-web-test-content", "is the image with test content"],
      ["portfolio-absent", "is not on this machine: download it first"],
    ]
    const literal = (text: string) => new RegExp(text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))

    const refused = (reason: RegExp, action = "start"): void => {
      const before = host.volumes()
      // systemd would refuse the sixth start in ten seconds by itself.
      host.run("systemctl reset-failed portfolio.service", true)
      host.run("journalctl --rotate --vacuum-time=1s >/dev/null 2>&1")
      assert.notEqual(host.run(`systemctl ${action} portfolio.service`, true).status, 0)
      const journal = host.run("journalctl --no-pager --output cat --unit portfolio.service").stdout
      // What the guards said in its place, which never has a secret nor the words of a client.
      const said = journal
        .split("\n")
        .filter((line) => /^(?:start guard|release images|postgres volume): /.test(line))
      assert.ok(
        reason.test(journal),
        `the journal has the refusal ${reason.source}, and not ${JSON.stringify(said)}`
      )
      assert.equal(host.volumes(), before, "no volume is created")
    }

    // The client of the host, with something of the test before it, until the end of `use`.
    const withClient = (cases: string, use: () => void): void => {
      host.run(`
cp /usr/bin/docker /usr/bin/docker.real
cat > /usr/bin/docker <<'FILE'
#!/bin/sh
real=/usr/bin/docker.real
case " $* " in
${cases}
esac
exec $real "$@"
FILE
chmod 755 /usr/bin/docker`)
      try {
        use()
      } finally {
        host.run("mv /usr/bin/docker.real /usr/bin/docker")
      }
    }

    await t.test(
      "refuses bad preparation without contacting the live registry (T45 B1)",
      async () => {
        const before = { containers: host.containers(), volumes: host.volumes() }
        const original = host.reference("portfolio-stand-in")
        const badName = original.replace("/portfolio-stand-in@", "/SENTINEL//rum@")
        const badDigest = `${original.slice(0, -1)}Z`
        const problems = [
          ["missing required image", ""],
          ["invalid repository with valid digest", badName],
          ["invalid digest", badDigest],
          ["test-content name", host.reference("portfolio-web-test-content")],
        ] as const
        try {
          for (const [problem, reference] of problems) {
            // The remaining images are valid and already present, including postgres.
            host.configure({ PORTFOLIO_RUM_GATEWAY_IMAGE: reference })
            const traffic = await host.registryRequests(() => {
              const result = host.run(prepare, true)
              assert.ok(result.status !== null && result.status !== 0)
              assert.match(result.stderr, /^release images: /)
              assert.doesNotMatch(result.stdout + result.stderr, /SENTINEL|pronto|@sha256:/)
            })
            assert.deepEqual(traffic, [], problem)
            assert.deepEqual(
              { containers: host.containers(), volumes: host.volumes() },
              before,
              problem
            )
          }
          host.configure({ PORTFOLIO_POSTGRES_VOLUME: "other-project" })
          const invalidVolume = await host.registryRequests(() => {
            const result = host.run(prepare, true)
            assert.equal(result.status, 1)
            assert.match(result.stderr, /effective database volume/)
            assert.doesNotMatch(result.stdout + result.stderr, /pronto|other-project/)
          })
          assert.deepEqual(invalidVolume, [])
          assert.deepEqual({ containers: host.containers(), volumes: host.volumes() }, before)
        } finally {
          host.configure({})
        }
      }
    )

    await t.test(
      "fails on a late pull error even with warm cache and keeps the diagnostics private (T45 B1)",
      async () => {
        const before = { containers: host.containers(), volumes: host.volumes() }
        const sentinel = "SENTINEL-of-the-preparation"
        const image = host.reference("postgres")
        host.run(`docker image inspect ${image} >/dev/null`)
        const requests = await host.registryRequests(() => {
          withClient(
            `  *" image pull "*" ${image} "*)
    "$real" "$@" || exit $?
    echo completed >> /root/prepare-pulls
    echo ${sentinel}
    echo ${sentinel} >&2
    exit 37 ;;`,
            () => {
              const result = host.run(prepare, true)
              assert.ok(result.status !== null && result.status !== 0)
              assert.match(result.stderr, /^release images: /)
              assert.doesNotMatch(result.stdout + result.stderr, /SENTINEL|pronto|@sha256:/)
              const logged = host.run(
                `systemd-cat -t portfolio-prepare-test sh -c '${prepare}'`,
                true
              )
              assert.ok(logged.status !== null && logged.status !== 0)
            }
          )
        })
        assert.ok(
          requests.includes(host.manifest("postgres")),
          "the warm pull contacted the live registry"
        )
        assert.equal(host.run("cat /root/prepare-pulls").stdout, "completed\ncompleted")
        const journal = await waitFor(() => {
          const text = host.run(
            "journalctl --no-pager --output cat -t portfolio-prepare-test"
          ).stdout
          return /^release images: /m.test(text) ? text : undefined
        })
        assert.doesNotMatch(journal, /SENTINEL|pronto|@sha256:/)
        host.run(`docker image inspect ${image} >/dev/null`)
        assert.deepEqual({ containers: host.containers(), volumes: host.volumes() }, before)
      }
    )

    await t.test("does not create a database on a new host by itself", () => {
      refused(/portfolio_postgres-data does not exist/)
      assert.equal(host.postgres(), "")
      const manual = host.run(`${compose} up --detach postgres 2>&1`, true)
      assert.notEqual(manual.status, 0, "nor does Compose alone")
      assert.ok(
        /external volume "portfolio_postgres-data" not found/.test(manual.stdout),
        "Compose misses the volume"
      )

      // The first installation of the guide.
      const volumes = host.volumes()
      assert.equal(host.run(prepare).stdout, "pronto", "prepare works before the volume exists")
      assert.equal(host.volumes(), volumes)
      assert.equal(host.postgres(), "")
      host.run(`
docker --context ${CONTEXT} volume create ${ORIGIN}
${compose} up --detach --wait postgres`)
      host.sql("create table marker as select 'origin' as name;")

      // Nothing starts with a refused image, and the registry still has the one that is absent.
      const before = host.containers()
      for (const [image, problem] of problems) {
        host.configure({ PORTFOLIO_WEB_IMAGE: host.reference(image) })
        refused(literal(`the image of web-a ${problem}`))
        assert.equal(host.containers(), before, image)
      }
      assert.equal(host.run("docker images --quiet 127.0.0.1:5000/portfolio-absent").stdout, "")
      host.configure({})
    })

    await t.test(
      "keeps check, project, start and reload local with the registry available (T45 B1)",
      async () => {
        const traffic = await host.registryRequests(() => {
          host.run(productGuard("check"))
          // The runbook receives the project on its private pipe, not the normal streams.
          host.run(`
project=$(${releaseImages} project /usr/bin/docker --host unix:///var/run/docker.sock ${composeArgs} \
  -- erasure-export backup local-backup 9>&1 >/dev/null)
[ -n "$project" ]`)
          host.run("systemctl reset-failed portfolio.service")
          host.run("systemctl start portfolio.service")
          host.run("systemctl reload portfolio.service")
        })
        assert.deepEqual(traffic, [])
      }
    )

    await t.test(
      "refuses separate readings with no registry traffic even when the cache is warm (T45 B1)",
      async (t) => {
        const state = () => ({ containers: host.containers(), volumes: host.volumes() })
        const before = state()
        const selected = `config --images ${PRODUCT_SERVICES.join(" ")}`
        const baseline = host.run(`${compose} ${selected}`)
        assert.equal(baseline.stderr, "")
        const references = baseline.stdout.split("\n")
        assert.equal(references.length, PRODUCT_SERVICES.length)
        const repositories = ["postgres", "portfolio-stand-in"]
        const expectedReferences = repositories.map((name) => host.reference(name))
        assert.deepEqual(new Set(references), new Set(expectedReferences))
        for (const reference of new Set(references)) {
          host.run(`docker image inspect ${reference} >/dev/null`)
        }
        const control = await host.registryRequests(() => {
          assert.equal(host.run(prepare).stdout, "pronto")
        })
        for (const repository of repositories) {
          assert.ok(control.includes(host.manifest(repository)), `warm pull of ${repository}`)
        }
        assert.deepEqual(state(), before)

        const out = "/root/b1-images.out"
        const err = "/root/b1-images.err"
        const witnessed = "/root/b1-images.confirmed"
        const sentinel = "SENTINEL-of-the-config"
        const expected = references.toSorted().join("\n")
        for (const [name, alter, refusal] of [
          [
            "a warning with status zero",
            `cat ${out} || exit $?
    printf '%s\\n' 'level=warning msg="${sentinel}"' >&2
    exit 0`,
            "Compose warned about the configuration, and nothing goes on with a warning: its message is not shown, because it may repeat a secret",
          ],
          [
            "one reference omitted from config --images",
            `sed '$d' ${out}
    exit $?`,
            "Compose did not name an image for each service",
          ],
        ] as const) {
          await t.test(name, async () => {
            try {
              const traffic = await host.registryRequests(() => {
                // Only the eight-service list is changed. In particular, the PostgreSQL-only list
                // and the structured reading still come from the unmodified client.
                withClient(
                  `  *" ${selected} "*)
    status=0
    "$real" "$@" > ${out} 2> ${err} || status=$?
    if [ "$status" -ne 0 ] || [ -s ${err} ]; then
      cat ${out}
      cat ${err} >&2
      exit "$status"
    fi
    [ "$(wc -l < ${out})" -eq ${PRODUCT_SERVICES.length} ] &&
      [ "$(sort ${out})" = '${expected}' ] || exit 97
    printf '%s\\n' confirmed > ${witnessed} || exit $?
    ${alter} ;;`,
                  () => {
                    const result = host.run(prepare, true)
                    assert.equal(host.run(`cat ${witnessed}`).stdout, "confirmed")
                    assert.deepEqual(
                      [result.status, result.stdout, result.stderr],
                      [1, "", `release images: ${refusal}`]
                    )
                    assert.doesNotMatch(result.stdout + result.stderr, /pronto|SENTINEL|@sha256:/)
                  }
                )
              })
              assert.deepEqual(traffic, [])
              assert.deepEqual(state(), before)
            } finally {
              host.run(`rm -f ${out} ${err} ${witnessed}`)
            }
          })
        }
      }
    )

    await t.test(
      "uses bracketed registry references as scalars from real Compose in all four modes",
      () => {
        // The start of this test is a stand-in, so what the guard finds healthy is already there.
        assert.deepEqual(host.product(), ALL_RUNNING)
        const digest = `sha256:${"f".repeat(64)}`
        const image = `[2001:db8::1]:5000/portfolio/web:Release_2@${digest}`
        const job = "[2001:db8::1]:5000/portfolio/jobs:Jobs_1"
        const up = "/root/ipv6-up.yml"
        const handed = "/root/ipv6-project.yml"
        const log = "/root/ipv6-calls"
        const before = { containers: host.containers(), volumes: host.volumes() }
        host.configure({ PORTFOLIO_WEB_IMAGE: image, PORTFOLIO_OPERATIONS_IMAGE: job })
        try {
          // Compose does all configuration readings. Only the IPv6 image effects and the final up
          // are stood in for; the real registry and systemd paths have their own tests.
          withClient(
            `  *" image pull "*" ${image} "*) echo pull >> ${log}; exit 0 ;;
  *" image inspect "*" ${image} "*)
    echo inspect >> ${log}
    printf '%s\\n' 'digest:"${image}"' end
    exit 0 ;;
  *" up -d --pull never --remove-orphans "*) cat > ${up}; exit 0 ;;
  *" up "*|*" image "*"[2001:db8::1]"*) exit 97 ;;`,
            () => {
              assert.equal(host.run(prepare).stdout, "pronto")
              host.run(productGuard("check"))
              host.run(productGuard("up"))
              host.run(`
project=$(${releaseImages} project /usr/bin/docker --host unix:///var/run/docker.sock ${composeArgs} \
  -- erasure-export backup local-backup 9>&1 >/dev/null)
test "$(printf '%s\\n' "$project" | head -n 1)" = ${ORIGIN}
printf '%s\\n' "$project" | tail -n +2 > ${handed}`)
            }
          )
          assert.equal(host.run(`cat ${log}`).stdout, "pull\ninspect\ninspect\ninspect")
          for (const file of [up, handed]) {
            const yaml = host.run(`cat ${file}`).stdout
            assert.ok(yaml.includes(`'${image}'`) || yaml.includes(JSON.stringify(image)))
            const rendered = host.run(
              `docker compose --project-directory /opt/portfolio --env-file /dev/null -f ${file} --profile '*' config --format json`
            )
            const { services } = JSON.parse(rendered.stdout) as RenderedCompose
            assert.equal(services["web-a"]?.image, image)
            assert.equal(services.backup?.image, job)
          }
          assert.deepEqual({ containers: host.containers(), volumes: host.volumes() }, before)
        } finally {
          host.configure({})
        }
      }
    )

    await t.test(
      "prepare rejects only the changed database mount before contacting the live registry",
      async () => {
        const file = "/opt/portfolio/infra/compose/compose.production.yml"
        const before = { containers: host.containers(), volumes: host.volumes() }
        // Compose gives them in any order.
        const configured = () =>
          host.run(`${compose} --profile '*' config --images`).stdout.split("\n").sort()
        const images = configured()
        host.run(`cp ${file} ${file}.original`)
        try {
          // Keep postgres-data in the render and change only what the PostgreSQL data path mounts.
          host.run(
            String.raw`sed -i 's|^      - postgres-data:/var/lib/postgresql$|      - postgres-data:/checked\n      - signoz-metadata-data:/var/lib/postgresql|' ${file}`
          )
          assert.deepEqual(configured(), images)
          const traffic = await host.registryRequests(() => {
            const result = host.run(prepare, true)
            assert.deepEqual(
              [result.status, result.stdout, result.stderr],
              [
                1,
                "",
                "release images: the database of the project does not mount its own volume, whole and alone",
              ]
            )
          })
          assert.deepEqual(traffic, [])
          assert.deepEqual({ containers: host.containers(), volumes: host.volumes() }, before)
        } finally {
          host.run(`mv ${file}.original ${file}`)
        }
      }
    )

    await t.test(
      "prepare refuses when only the database volume is no longer external",
      async () => {
        const file = "/opt/portfolio/infra/compose/compose.production.yml"
        const before = { containers: host.containers(), volumes: host.volumes() }
        host.run(`cp ${file} ${file}.original`)
        try {
          host.run(
            `sed -i '/^  postgres-data:$/,+2 s/^    external: true$/    external: false/' ${file}`
          )
          const traffic = await host.registryRequests(() => {
            const result = host.run(prepare, true)
            assert.deepEqual(
              [result.status, result.stdout, result.stderr],
              [1, "", "release images: the database volume is not declared external"]
            )
          })
          assert.deepEqual(traffic, [])
          assert.deepEqual({ containers: host.containers(), volumes: host.volumes() }, before)
        } finally {
          host.run(`mv ${file}.original ${file}`)
        }
      }
    )

    await t.test(
      "the unit refuses a lost prepared image without a pull or a stack change (T45 B1)",
      async () => {
        const missing = host.reference(PREPARED)
        assert.deepEqual(host.product(), ALL_RUNNING)
        const before = { containers: host.containers(), volumes: host.volumes() }
        host.configure({ PORTFOLIO_RUM_GATEWAY_IMAGE: missing })
        try {
          const fetched = await host.registryRequests(() => {
            assert.equal(host.run(prepare).stdout, "pronto")
            host.run(`docker image inspect ${missing} >/dev/null`)
          })
          assert.ok(fetched.includes(host.manifest(PREPARED)))
          host.run(`docker image rm ${missing}`)
          assert.equal(host.run(`docker image inspect ${missing}`, true).status, 1)

          const traffic = await host.registryRequests(() => {
            refused(/the image of rum-a is not on this machine: download it first/, "reload")
            assert.equal(host.run("systemctl is-active portfolio.service").stdout, "active")
            assert.deepEqual({ containers: host.containers(), volumes: host.volumes() }, before)
          })
          assert.deepEqual(traffic, [])
        } finally {
          host.configure({})
          host.run(`docker image rm --force ${missing}`, true)
        }
      }
    )

    await t.test(
      "starts offline with exactly the digests fetched by the cold prepare (T45 B1)",
      async () => {
        host.run("systemctl stop portfolio.service")
        const before = { containers: host.containers(), volumes: host.volumes() }
        const product = host.run(
          "docker ps --all --quiet --filter label=com.docker.compose.project=portfolio"
        )
        assert.equal(
          product.stdout,
          "",
          "the offline start cannot reuse existing product containers"
        )
        const cold = host.reference(PREPARED)
        const changed = host.reference("portfolio-next")
        const captured = {
          PORTFOLIO_RUM_GATEWAY_IMAGE: cold,
          PORTFOLIO_OPERATIONS_IMAGE: host.reference("portfolio-title"),
        }
        host.configure(captured)
        assert.equal(host.run(`docker image inspect ${cold}`, true).status, 1, "not in the cache")
        const requests = await host.registryRequests(() => {
          withClient(
            `  *" image pull "*)
    sed -i 's|^PORTFOLIO_RUM_GATEWAY_IMAGE=.*|PORTFOLIO_RUM_GATEWAY_IMAGE=${changed}|' /etc/portfolio/portfolio.env ;;`,
            () => {
              const result = host.run(prepare)
              assert.deepEqual([result.stdout, result.stderr], ["pronto", ""])
            }
          )
        })
        const repositories = ["postgres", "portfolio-stand-in", PREPARED]
        for (const image of repositories) {
          assert.ok(requests.includes(host.manifest(image)), `${image} by its digest`)
        }
        const allowed = new Set(repositories.flatMap((image) => host.manifestsOf(image)))
        assert.deepEqual(
          requests.filter((path) => path.includes("/manifests/") && !allowed.has(path)),
          [],
          "only the captured images, and what their digests name"
        )
        assert.ok(
          !requests.some((path) => path.startsWith("/v2/portfolio-next/")),
          "nothing of the image that came to the file later"
        )
        host.run(`grep -Fx 'PORTFOLIO_RUM_GATEWAY_IMAGE=${changed}' /etc/portfolio/portfolio.env`)
        assert.deepEqual({ containers: host.containers(), volumes: host.volumes() }, before)
        // Use the configuration that was just prepared, without another pull or any prestarted service.
        host.configure(captured)
        const prepared = new Map(
          repositories.map((repository) => {
            const reference = host.reference(repository)
            const id = host.run(`docker image inspect --format '{{.Id}}' ${reference}`).stdout
            assert.match(id, /^sha256:[0-9a-f]{64}$/)
            return [repository, `${reference} ${id}`] as const
          })
        )
        host.run("docker rm --force --volumes registry")
        host.run("systemctl enable --now portfolio.service")
        const actual = host
          .run(
            `
docker ps --quiet --filter label=com.docker.compose.project=portfolio |
  xargs --no-run-if-empty docker inspect --format '{{index .Config.Labels "com.docker.compose.service"}} {{.Config.Image}} {{.Image}}'
`
          )
          .stdout.split("\n")
          .sort()
        const expected = PRODUCT_SERVICES.map((service) => {
          if (service === "postgres") return `${service} ${prepared.get("postgres")}`
          const repository = service.startsWith("rum-") ? PREPARED : "portfolio-stand-in"
          return `${service} ${prepared.get(repository)}`
        }).sort()
        assert.deepEqual(
          actual,
          expected,
          "all eight services run the prepared references and image IDs"
        )
        assert.equal(host.database(), "origin")
        host.configure({})
        host.run("systemctl reload portfolio.service")
      }
    )

    await t.test("keeps every running container when a reload names a refused image", () => {
      const before = host.containers()
      assert.equal(before.split("\n").length, 8)
      for (const [image, problem] of problems) {
        for (const [variable, service] of [
          ["PORTFOLIO_WEB_IMAGE", "web-a"],
          ["PORTFOLIO_WORKER_IMAGE", "worker"],
        ] as const) {
          host.configure({ [variable]: host.reference(image) })
          refused(literal(`the image of ${service} ${problem}`), "reload")
          assert.equal(host.containers(), before, `${variable}: ${image}`)
          assert.equal(host.run("systemctl is-active portfolio.service").stdout, "active")
        }
      }
      // The volume is still checked after the images, before anything changes.
      host.configure({ PORTFOLIO_POSTGRES_VOLUME: "portfolio-missing" })
      refused(/portfolio-missing does not exist/, "reload")
      assert.equal(host.containers(), before)

      // A digest that changes while the checks run is not the one that starts.
      host.configure({})
      const marked = host.reference("portfolio-marked")
      host.run(`
cp /usr/bin/docker /usr/bin/docker.real
cat > /usr/bin/docker <<'FILE'
#!/bin/sh
case " $* " in
  *" image inspect "*) sed -i 's|^PORTFOLIO_WEB_IMAGE=.*|PORTFOLIO_WEB_IMAGE=${marked}|' /etc/portfolio/portfolio.env ;;
esac
exec /usr/bin/docker.real "$@"
FILE
chmod 755 /usr/bin/docker
systemctl reload portfolio.service
mv /usr/bin/docker.real /usr/bin/docker
grep -q '${marked}' /etc/portfolio/portfolio.env`)
      assert.equal(host.containers(), before, "the same project, so nothing was created again")

      const running = () =>
        host.run(
          "docker inspect --format '{{.Config.Image}}' $(docker ps --quiet --filter label=com.docker.compose.service=web-a)"
        ).stdout
      const database = host.postgres()
      const next = host.reference("portfolio-next")
      host.configure({ PORTFOLIO_WEB_IMAGE: next })
      host.run("systemctl reload portfolio.service")
      assert.equal(running(), next)
      host.configure({})
      host.run("systemctl reload portfolio.service")
      assert.equal(running(), host.reference("portfolio-stand-in"), "the return digest is there")
      assert.equal(host.postgres(), database)
    })

    await t.test("starts the restored database after the steps of the restoration", async () => {
      // Steps 2 and 5 of the operator: the origin stops and becomes unreadable, and the new server has
      // its own container, password and volume.
      host.run(`
systemctl stop portfolio.service
docker run --rm --user 0:0 --network none --entrypoint chmod -v ${ORIGIN}:/origin ${POSTGRES_IMAGE} 0 /origin
docker volume create ${RESTORED}
docker run --detach --name ${RESTORED} --restart unless-stopped --network none \
  --env POSTGRES_PASSWORD=new-password --env POSTGRES_DB=portfolio \
  -v ${RESTORED}:/var/lib/postgresql ${POSTGRES_IMAGE}
until docker exec ${RESTORED} pg_isready -q -h 127.0.0.1 -U postgres -d portfolio; do sleep 1; done`)
      host.sql("create table marker as select 'restored' as name;", RESTORED)

      // The operator forgot the variable, and the origin does not come back.
      refused(/portfolio_postgres-data has no PostgreSQL 18 database that the server can read/)
      // The container that looked inside the volume came after the record.
      assert.equal(host.isPending(), true)
      host.reconcile()

      const restored = {
        PORTFOLIO_POSTGRES_VOLUME: RESTORED,
        PORTFOLIO_POSTGRES_ADMIN_PASSWORD: "new-password",
      }
      host.configure(restored)
      refused(/portfolio-restored is also used by a container to remove first: [0-9a-f]{64}$/m)
      host.run(`docker stop ${RESTORED}`)
      refused(/portfolio-restored is also used by a container/)
      host.run(`docker rm ${RESTORED}`)
      host.run("systemctl start portfolio.service")
      assert.equal(host.database(), "restored")

      await host.reboot()
      await host.settle()
      assert.equal(host.run("systemctl is-active portfolio.service").stdout, "active")
      assert.equal(host.database(), "restored", "after a reboot")
      await host.powerCut()
      await host.settle()
      assert.equal(host.run("systemctl is-active portfolio.service").stdout, "active")
      assert.equal(host.database(), "restored", "after a power cut")
      assert.equal(host.usersOf(ORIGIN), "")
    })

    await t.test("keeps the running database when a reload names a wrong one", () => {
      host.run(`
docker volume create portfolio-empty
docker volume create other-project
docker volume create portfolio-old-server
docker run --rm --entrypoint sh -v portfolio-old-server:/data ${POSTGRES_IMAGE} -c '
  mkdir -p /data/18/docker && echo 17 > /data/18/docker/PG_VERSION && chown -R postgres /data/18'`)
      const running = host.postgres()
      // Looking inside the volume takes a container, so its refusal waits for the operator.
      for (const [volume, reason, looked] of [
        ["portfolio-missing", /portfolio-missing does not exist/, false],
        ["portfolio-empty", /portfolio-empty has no PostgreSQL 18 database/, true],
        ["portfolio-old-server", /portfolio-old-server has no PostgreSQL 18 database/, true],
        ["other-project", /PORTFOLIO_POSTGRES_VOLUME must be/, false],
        ["", /portfolio_postgres-data has no PostgreSQL 18 database/, true],
      ] as const) {
        host.configure({
          PORTFOLIO_POSTGRES_VOLUME: volume,
          PORTFOLIO_POSTGRES_ADMIN_PASSWORD: "new-password",
        })
        refused(reason, "reload")
        assert.equal(host.postgres(), running, `${volume}: the container is the same`)
        assert.equal(host.database(), "restored")
        assert.equal(host.isPending(), looked, volume)
        if (looked) host.reconcile()
      }
      assert.equal(
        host.run(
          `docker run --rm --entrypoint ls -v portfolio-empty:/data:ro,nocopy ${POSTGRES_IMAGE} -A /data`
        ).stdout,
        "",
        "the empty volume stays empty"
      )
    })

    await t.test("keeps the running database when the Compose file mounts another volume", () => {
      const file = "/opt/portfolio/infra/compose/compose.production.yml"
      const before = host.containers()
      // The name in portfolio.env and in the project is the right one, and only the mounts are not.
      host.configure({
        PORTFOLIO_POSTGRES_VOLUME: RESTORED,
        PORTFOLIO_POSTGRES_ADMIN_PASSWORD: "new-password",
      })
      host.run(`cp -p ${file} /root/compose.yml`)
      try {
        host.run(`
sed -i -e 's|^      - postgres-data:/var/lib/postgresql$|      - postgres-data:/checked\\n      - other-data:/var/lib/postgresql|' \
  -e 's|^volumes:$|volumes:\\n  other-data:\\n    name: portfolio-empty\\n    external: true|' ${file}
grep -qx '      - other-data:/var/lib/postgresql' ${file}
grep -qx '    name: portfolio-empty' ${file}`)
        refused(
          /^release images: the database of the project does not mount its own volume, whole and alone$/m,
          "reload"
        )
        assert.equal(host.containers(), before, "nothing was created, stopped or started")
        assert.equal(host.usersOf("portfolio-empty"), "")
        assert.equal(host.database(), "restored")
      } finally {
        host.run(`mv /root/compose.yml ${file}`)
      }
    })

    await t.test("replaces the container of another volume, after a power cut too", async () => {
      // Back to the origin, as when the operator abandons a restoration.
      host.run(
        `docker run --rm --user 0:0 --entrypoint chmod -v ${ORIGIN}:/origin ${POSTGRES_IMAGE} 755 /origin`
      )
      host.configure({})
      await host.powerCut()
      await host.settle()
      assert.equal(host.database(), "origin")
      assert.equal(host.usersOf(RESTORED), "")

      host.configure({
        PORTFOLIO_POSTGRES_VOLUME: RESTORED,
        PORTFOLIO_POSTGRES_ADMIN_PASSWORD: "new-password",
      })
      host.run("systemctl reload portfolio.service")
      assert.equal(host.database(), "restored")
      assert.equal(host.usersOf(ORIGIN), "")
    })

    await t.test(
      "keeps the failure of a start, and stops what came to the volume with it",
      async () => {
        const restored = {
          PORTFOLIO_POSTGRES_VOLUME: RESTORED,
          PORTFOLIO_POSTGRES_ADMIN_PASSWORD: "new-password",
        }
        const gate = "/run/portfolio-firewall/loaded"
        const name = "free-name-of-another-project"
        const database = host.state(host.postgres())
        const read = (file: string) => host.run(`cat /root/start/${file}`).stdout
        const cursor = /cursor: (\S+)/.exec(
          host.run("journalctl --lines 0 --show-cursor").stdout
        )?.[1]
        assert.ok(cursor, "only what comes after it counts")
        const journal = () =>
          host.run(
            `journalctl --no-pager --output cat --after-cursor '${cursor}' --unit portfolio.service`
          ).stdout
        try {
          // Another image makes Compose create the worker again, and the real Docker refuses it without the
          // file of the firewall. No check before the start looks at that file. The intruder comes at the
          // call of the start, so always after those checks. It only sleeps, and cannot write.
          host.configure({ ...restored, PORTFOLIO_WORKER_IMAGE: host.reference("portfolio-next") })
          host.run(`
mkdir /root/start
mv ${gate} ${gate}.aside
cp /usr/bin/docker /usr/bin/docker.real
cat > /usr/bin/docker <<'FILE'
#!/bin/sh
real=/usr/bin/docker.real
case " $* " in
  *" compose "*" up "*) ;;
  *) exec $real "$@" ;;
esac
$real run --detach --init --name ${name} --network none --entrypoint sleep \
  --mount type=volume,src=${RESTORED},dst=/data,readonly,volume-nocopy \
  ${POSTGRES_IMAGE} 3600 </dev/null > /root/start/intruder
$real "$@" > /root/start/said 2>&1 && status=0 || status=$?
echo $status > /root/start/status
$real ps --quiet --no-trunc --filter volume=${RESTORED} > /root/start/running
cat /root/start/said >&2
# A failure of the checks is always 1, so the one of the start leaves with a number of its own.
[ $status -eq 0 ] || status=$((status + 40))
exit $status
FILE
chmod 755 /usr/bin/docker`)
          const reload = host.run("systemctl reload portfolio.service", true)

          assert.notEqual(reload.status, 0)
          const said = read("said")
          const status = Number(read("status"))
          assert.ok(status > 0, "the real start failed")
          assert.ok(
            said.includes(gate),
            "Docker refused the worker without the file of the firewall"
          )
          const show = host.run("systemctl show --property ExecReload portfolio.service").stdout
          assert.ok(
            / code=exited ; status=(\d+)/.exec(show)?.[1] === String(status + 40),
            "systemd has the status of the start, and not the one of a check"
          )
          assert.equal(host.run("systemctl is-active portfolio.service").stdout, "active")

          // Both ran on the volume when the start failed, and only the one of the product still does.
          const intruder = read("intruder")
          const product = database.split(" ")[0] ?? ""
          assert.ok(
            isDeepStrictEqual(read("running").split("\n").sort(), [intruder, product].sort()),
            "both ran when the start failed"
          )
          assert.ok(
            new RegExp(`^${intruder} \\S+ exited$`).test(host.state(name)),
            "the intruder stopped"
          )
          assert.ok(host.state(product) === database, "the database never stopped")
          assert.equal(host.database(), "restored")

          // The journal gets the lines of the script in order, so with the last one it has them all.
          const last = `postgres volume: unexpected container(s) mount ${RESTORED} and were stopped: ${intruder}`
          await waitFor(() => journal().includes(last) || undefined).catch(() => undefined)
          const told = journal()
          assert.ok(
            isDeepStrictEqual(
              told.split("\n").filter((line) => /^(?:release images|postgres volume): /.test(line)),
              [
                "release images: the start failed, and containers may have changed: check them before you repeat",
                last,
              ]
            ),
            "the journal has the two lines of the guards, in order, and no other of theirs"
          )
          const words = said.split("\n").flatMap((line) => line.trim() || [])
          for (const text of [told, reload.stdout, reload.stderr]) {
            assert.ok(!text.includes(name), "no name of a container is told")
            assert.ok(!words.some((line) => text.includes(line)), "no line of the client is told")
          }
        } finally {
          host.run(
            `
[ ! -e /usr/bin/docker.real ] || mv /usr/bin/docker.real /usr/bin/docker
[ ! -e ${gate}.aside ] || mv ${gate}.aside ${gate}
rm -rf /root/start
docker rm --force ${name}`,
            true
          )
          host.configure(restored)
        }
        refused(
          /a previous start was not confirmed \(attempt [0-9a-f]{32}, stage start\)/,
          "reload"
        )
        host.reconcile(true)
        host.run("systemctl reload portfolio.service")
        assert.equal(host.usersOf(RESTORED), host.postgres(), "only the product is on the volume")
        assert.ok(host.state(host.postgres()) === database, "the same database, never stopped")
        assert.equal(host.database(), "restored")
      }
    )

    await t.test("gives a service the value that was checked, and not a later one", () => {
      // The usual forms that Compose, or a shell, would change.
      const value = 'a $OTHER ${OTHER} "b" # c'
      const write = (line: string) =>
        host.run(`umask 077
cat > /etc/portfolio/api.env <<'FILE'\nOTHER=defined\n${line}\nFILE`)
      const inService = (name: string) =>
        host.run(
          `docker exec $(docker ps --quiet --filter label=com.docker.compose.service=${name}) printenv LITERAL`
        ).stdout
      try {
        write(`LITERAL='${value}'`)
        // The images are asked about after the only reading and before the start.
        withClient(
          `  *" image inspect "*) printf 'LITERAL=late\\n' > /etc/portfolio/api.env ;;`,
          () => host.run("systemctl reload portfolio.service")
        )
        assert.equal(host.run("cat /etc/portfolio/api.env").stdout, "LITERAL=late")
        for (const name of ["api-a", "api-b"]) assert.equal(inService(name), value, name)

        // The same value without its quotes never gets to a service.
        const before = host.containers()
        write("LITERAL=a $OTHER")
        refused(literal("api.env, line 2: Compose would replace the $ there"), "reload")
        assert.equal(host.containers(), before)
        assert.equal(inService("api-a"), value)
      } finally {
        host.run("rm -f /etc/portfolio/api.env")
      }
      host.run("systemctl reload portfolio.service")
      assert.equal(host.database(), "restored")
    })

    await t.test(
      "proves a backslash-dollar in double quotes inside both API containers, or refuses it",
      async () => {
        const names = ["api-a", "api-b"]
        const write = (line: string) =>
          host.run(`umask 077
cat > /etc/portfolio/api.env <<'FILE'
OTHER=defined
${line}
FILE`)
        const expectLiteral = (value: string) => {
          for (const name of names) {
            const output = host.run(`
printf 'begin\\n'
docker exec $(docker ps --quiet --filter label=com.docker.compose.service=${name}) printenv OTHER LITERAL
printf 'end\\n'`).stdout
            assert.equal(output, `begin\ndefined\n${value}\nend`, name)
          }
        }
        const reload = () => {
          const cursor = /cursor: (\S+)/.exec(
            host.run("journalctl --lines 0 --show-cursor").stdout
          )?.[1]
          assert.ok(cursor, "the refusal has to come from this reload")
          const result = host.run("systemctl reload portfolio.service", true)
          const journal = () =>
            host.run(
              `journalctl --no-pager --output cat --after-cursor '${cursor}' --unit portfolio.service`
            ).stdout
          return { result, journal }
        }
        const expectRefusal = async ({ result, journal }: ReturnType<typeof reload>) => {
          assert.equal(result.status, 1)
          const messages = await waitFor(() => {
            const lines = journal()
              .split("\n")
              .filter((line) => line.startsWith("release images: "))
            return lines.length > 0 ? lines : undefined
          })
          assert.deepEqual(messages, [
            "release images: api.env, line 2: Compose would replace the $ there, so use single quotes",
          ])
          assert.equal(host.run("systemctl is-active portfolio.service").stdout, "active")
        }

        try {
          // A different literal makes it impossible for a skipped reload to pass the escaped case.
          write("LITERAL='control $OTHER'")
          host.run("systemctl reload portfolio.service")
          expectLiteral("control $OTHER")
          const before = { containers: host.containers(), volumes: host.volumes() }

          write('LITERAL="a $OTHER"')
          await expectRefusal(reload())
          assert.deepEqual({ containers: host.containers(), volumes: host.volumes() }, before)

          write(String.raw`LITERAL="a \$OTHER"`)
          const escaped = reload()
          if (escaped.result.status === 0) {
            expectLiteral("a $OTHER")
          } else {
            await expectRefusal(escaped)
            assert.deepEqual({ containers: host.containers(), volumes: host.volumes() }, before)
            expectLiteral("control $OTHER")
          }
        } finally {
          host.run("rm -f /etc/portfolio/api.env")
          host.run("systemctl reload portfolio.service")
        }
      }
    )

    await t.test("tells nothing of a check of the volume that fails after its answer", async () => {
      const said = "SENTINEL-of-the-client"
      const before = host.containers()
      const cursor = /cursor: (\S+)/.exec(
        host.run("journalctl --lines 0 --show-cursor").stdout
      )?.[1]
      assert.ok(cursor, "only what comes after it counts")
      const journal = () =>
        host.run(
          `journalctl --no-pager --output cat --after-cursor '${cursor}' --unit portfolio.service`
        ).stdout
      // The real check of the volume runs and ends well, and only then the client fails.
      withClient(
        `  *" run "*" --entrypoint grep "*)
    $real "$@" && status=0 || status=$?
    echo $status > /root/probe
    echo ${said}
    echo ${said} >&2
    exit 1 ;;`,
        () => {
          const reload = host.run("systemctl reload portfolio.service", true)
          assert.notEqual(reload.status, 0)
          for (const text of [reload.stdout, reload.stderr]) assert.ok(!text.includes(said))
        }
      )
      assert.equal(host.run("cat /root/probe; rm /root/probe").stdout, "0", "it had ended well")
      const last = `postgres volume: ${RESTORED} has no PostgreSQL 18 database that the server can read`
      await waitFor(() => journal().includes(last) || undefined).catch(() => undefined)
      const told = journal()
      assert.ok(told.includes(last), "the journal has the refusal of the check")
      assert.ok(!told.includes(said), "and no word of the client")
      assert.equal(host.containers(), before, "nothing changed")
      assert.equal(host.run("systemctl is-active portfolio.service").stdout, "active")
      host.reconcile()
      host.run("systemctl reload portfolio.service")
      assert.equal(host.isPending(), false, "a start that was confirmed leaves no record")
    })
  })
})
