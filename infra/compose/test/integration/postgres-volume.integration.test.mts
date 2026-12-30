// The database that the host chose, after a restoration too (Spec 004, 8.2, T41, T44): the versioned
// portfolio.service, Compose file and volume check under a real systemd and a Docker engine of their
// own, with PostgreSQL 18, reboots and a power cut. API, worker, web and RUM gateway are stand-ins
// that only answer their healthchecks, pulled by digest from a registry inside the machine that is gone
// before the product starts: no start or reload may download anything (Spec 005, CA-40).
import assert from "node:assert/strict"
import { cpSync, mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { describe, it } from "node:test"

import { REGISTRY_IMAGE } from "../../../docker/test/helpers/containers.mts"
import { FIXTURE_ENV, productionCompose, ROOT } from "../helpers/compose.mts"
import { docker } from "../helpers/fixture.mts"
import { SystemdMachine } from "../helpers/systemd-machine.mts"

const ORIGIN = "portfolio_postgres-data"
const RESTORED = "portfolio-restored"
const REGISTRY = "127.0.0.1:5000"
const POSTGRES_IMAGE = "postgres-under-test:18"
// The images that the operator may name, by repository, with the labels of each one.
const PRODUCT_IMAGES = {
  "portfolio-stand-in": ["org.opencontainers.image.title=portfolio"],
  "portfolio-next": ["org.opencontainers.image.title=portfolio-next"],
  "portfolio-marked": ["io.portfolio.content=test"],
  "portfolio-empty-mark": ["io.portfolio.content="],
  "portfolio-title": ["org.opencontainers.image.title=portfolio-web-test-content"],
  "portfolio-web-test-content": ["note=only the name"],
  "portfolio-absent": ["note=never pulled again"],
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

const compose = `docker compose --project-name portfolio --project-directory /opt/portfolio \
  --env-file /etc/portfolio/portfolio.env \
  -f /opt/portfolio/infra/compose/compose.production.yml`

class DockerHost extends SystemdMachine {
  // Each repository to its reference by digest, as Docker pulled it.
  private readonly pulled = new Map<string, string>()

  constructor() {
    super("docker-host", "docker-host", ["--privileged"])
  }

  install(): void {
    const { tree } = this
    for (const name of [
      "compose.production.yml",
      "release-images.sh",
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
docker run --detach --name registry --network host ${this.name}-registry
until docker pull ${REGISTRY}/none 2>&1 | grep -q 'not found\\|unknown'; do sleep 1; done`)
    for (const repository of [...Object.keys(PRODUCT_IMAGES), "postgres"]) {
      const reference = `${REGISTRY}/${repository}`
      const { stdout } = this.run(`
docker tag ${this.name}-${repository} ${reference}:pushed
docker push ${reference}:pushed`)
      const digest = /digest: (sha256:[0-9a-f]{64})/.exec(stdout)?.[1]
      assert.ok(digest, stdout)
      this.run(`docker rmi ${reference}:pushed ${this.name}-${repository}`)
      this.pulled.set(repository, `${reference}@${digest}`)
      this.pull(repository)
    }
    this.run(`docker rmi --force ${this.reference("portfolio-absent")}`)
    this.configure({})
  }

  reference(repository: string): string {
    const reference = this.pulled.get(repository)
    assert.ok(reference, repository)
    return reference
  }

  pull(repository: string): void {
    this.run(`docker pull --quiet ${this.reference(repository)}`)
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

  volumes(): string {
    return this.run("docker volume ls --quiet | sort").stdout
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

const NODE_IMAGE = String(productionCompose().services["signoz-retention"]?.image)
const POSTGRES_SOURCE = String(productionCompose().services.postgres?.image)

describe("active PostgreSQL volume (T41, T44)", { timeout: 1_200_000 }, () => {
  it("starts the database that the host chose and never another one", async (t) => {
    const host = new DockerHost()
    t.after(() => host.remove())
    await host.start()
    host.install()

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
      assert.match(journal, reason)
      assert.equal(host.volumes(), before, "no volume is created")
    }

    await t.test("does not create a database on a new host by itself", () => {
      refused(/portfolio_postgres-data does not exist/)
      assert.equal(host.postgres(), "")
      const manual = host.run(`${compose} up --detach postgres 2>&1`, true)
      assert.notEqual(manual.status, 0, "nor does Compose alone")
      assert.match(manual.stdout, /external volume "portfolio_postgres-data" not found/)

      // The first installation of the guide.
      host.run(`
docker volume create ${ORIGIN}
${compose} up --detach --wait postgres`)
      host.sql("create table marker as select 'origin' as name;")

      // Nothing starts with a refused image, and the registry still has the one that is absent.
      const before = host.containers()
      for (const [image, problem] of problems) {
        host.configure({ PORTFOLIO_WEB_IMAGE: host.reference(image) })
        refused(literal(`${host.reference(image)} ${problem}`))
        assert.equal(host.containers(), before, image)
      }
      assert.equal(host.run("docker images --quiet 127.0.0.1:5000/portfolio-absent").stdout, "")
      host.configure({})
      host.run("docker rm --force --volumes registry")
      host.run("systemctl reset-failed portfolio.service", true)
      host.run("systemctl enable --now portfolio.service")
      assert.equal(host.database(), "origin")
    })

    await t.test("keeps every running container when a reload names a refused image", () => {
      const before = host.containers()
      assert.equal(before.split("\n").length, 8)
      for (const [image, problem] of problems) {
        for (const variable of ["PORTFOLIO_WEB_IMAGE", "PORTFOLIO_WORKER_IMAGE"]) {
          host.configure({ [variable]: host.reference(image) })
          refused(literal(`${host.reference(image)} ${problem}`), "reload")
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

      const restored = {
        PORTFOLIO_POSTGRES_VOLUME: RESTORED,
        PORTFOLIO_POSTGRES_ADMIN_PASSWORD: "new-password",
      }
      host.configure(restored)
      refused(/portfolio-restored is also used by a container to remove first: portfolio-restored/)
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
      for (const [volume, reason] of [
        ["portfolio-missing", /portfolio-missing does not exist/],
        ["portfolio-empty", /portfolio-empty has no PostgreSQL 18 database/],
        ["portfolio-old-server", /portfolio-old-server has no PostgreSQL 18 database/],
        ["other-project", /PORTFOLIO_POSTGRES_VOLUME must be/],
        ["", /portfolio_postgres-data has no PostgreSQL 18 database/],
      ] as const) {
        host.configure({
          PORTFOLIO_POSTGRES_VOLUME: volume,
          PORTFOLIO_POSTGRES_ADMIN_PASSWORD: "new-password",
        })
        refused(reason, "reload")
        assert.equal(host.postgres(), running, `${volume}: the container is the same`)
        assert.equal(host.database(), "restored")
      }
      assert.equal(
        host.run(
          `docker run --rm --entrypoint ls -v portfolio-empty:/data:ro,nocopy ${POSTGRES_IMAGE} -A /data`
        ).stdout,
        "",
        "the empty volume stays empty"
      )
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
  })
})
