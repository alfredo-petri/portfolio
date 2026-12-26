// The database that the host chose, after a restoration too (Spec 004, 8.2, T41, T44): the versioned
// portfolio.service, Compose file and volume check under a real systemd and a Docker engine of their
// own, with PostgreSQL 18, reboots and a power cut. API, worker, web and RUM gateway are stand-ins
// that only answer their healthchecks.
import assert from "node:assert/strict"
import { cpSync, mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { describe, it } from "node:test"

import { FIXTURE_ENV, productionCompose, ROOT } from "../helpers/compose.mts"
import { docker } from "../helpers/fixture.mts"
import { SystemdMachine } from "../helpers/systemd-machine.mts"

const ORIGIN = "portfolio_postgres-data"
const RESTORED = "portfolio-restored"
const PRODUCT_IMAGE = "product-stand-in:test"
const POSTGRES_IMAGE = "postgres-under-test:18"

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
  constructor() {
    super("docker-host", "docker-host", ["--privileged"])
  }

  install(): void {
    const { tree } = this
    for (const name of ["compose.production.yml", "postgres-volume.sh", "postgres-lock.sh"]) {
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
    this.configure({})

    const context = join(this.directory, "product")
    mkdirSync(context)
    writeFileSync(join(context, "product.mjs"), PRODUCT)
    writeFileSync(
      join(context, "Dockerfile"),
      `FROM ${NODE_IMAGE}\nCOPY product.mjs /product.mjs\nCMD ["node", "/product.mjs"]\n`
    )
    docker(["build", "--quiet", "--tag", `${this.name}-product`, context], { timeout: 300_000 })
    docker(["pull", "--quiet", POSTGRES_SOURCE], { timeout: 300_000 })
    docker(["tag", POSTGRES_SOURCE, `${this.name}-postgres`])
    const archive = join(this.tree, "root/images.tar")
    mkdirSync(join(archive, ".."), { recursive: true })
    docker(["save", "--output", archive, `${this.name}-product`, `${this.name}-postgres`])
    this.copyTree()
    this.run(`
chown -R root:root /etc/systemd /etc/portfolio /opt /usr/sbin/nft
systemd-tmpfiles --create /etc/tmpfiles.d/portfolio.conf
systemctl daemon-reload
systemctl enable docker.service portfolio-firewall.service
systemctl start docker.service portfolio-firewall.service
docker load --quiet --input /root/images.tar
docker tag ${this.name}-product ${PRODUCT_IMAGE}
docker tag ${this.name}-postgres ${POSTGRES_IMAGE}
rm /root/images.tar`)
  }

  private environment(changes: Record<string, string>): string {
    const images = Object.fromEntries(
      Object.keys(FIXTURE_ENV)
        .filter((name) => /^PORTFOLIO_\w+_IMAGE$/.test(name))
        .map((name) => [name, PRODUCT_IMAGE])
    )
    const values = {
      ...FIXTURE_ENV,
      ...images,
      PORTFOLIO_POSTGRES_IMAGE: POSTGRES_IMAGE,
      ...changes,
    }
    return Object.entries(values)
      .map(([name, value]) => `${name}=${value}\n`)
      .join("")
  }

  // The file of the operator, in the machine or, before the installation, in its tree.
  configure(changes: Record<string, string>, installed = false): void {
    const text = this.environment(changes)
    if (installed) this.run(`cat > /etc/portfolio/portfolio.env <<'FILE'\n${text}FILE`)
    else this.write("etc/portfolio/portfolio.env", text, 0o600)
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
    docker(["rmi", "--force", `${this.name}-product`, `${this.name}-postgres`], {
      allowFailure: true,
    })
  }
}

const NODE_IMAGE = String(productionCompose().services["signoz-retention"]?.image)
const POSTGRES_SOURCE = String(productionCompose().services.postgres?.image)

describe("active PostgreSQL volume (T41, T44)", { timeout: 1_800_000 }, () => {
  it("starts the database that the host chose and never another one", async (t) => {
    const host = new DockerHost()
    t.after(() => host.remove())
    await host.start()
    host.install()

    const refused = (reason: RegExp, action = "start"): void => {
      const before = host.volumes()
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
      host.run("systemctl enable --now portfolio.service")
      assert.equal(host.database(), "origin")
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
      host.configure(restored, true)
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
        host.configure(
          {
            PORTFOLIO_POSTGRES_VOLUME: volume,
            PORTFOLIO_POSTGRES_ADMIN_PASSWORD: "new-password",
          },
          true
        )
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
      host.configure({}, true)
      await host.powerCut()
      await host.settle()
      assert.equal(host.database(), "origin")
      assert.equal(host.usersOf(RESTORED), "")

      host.configure(
        {
          PORTFOLIO_POSTGRES_VOLUME: RESTORED,
          PORTFOLIO_POSTGRES_ADMIN_PASSWORD: "new-password",
        },
        true
      )
      host.run("systemctl reload portfolio.service")
      assert.equal(host.database(), "restored")
      assert.equal(host.usersOf(ORIGIN), "")
    })

    await t.test("stops a container that mounts the volume after the start and fails", () => {
      // The unit runs in the background; the intruder appears once the expected container exists,
      // after the check of ExecStartPre, and the check after the start still sees it.
      const script = `
systemctl stop portfolio.service
rm -f /tmp/start.status
(systemctl start portfolio.service >/tmp/start.out 2>&1; echo $? >/tmp/start.status) &
for i in $(seq 1 200); do
  if [ -n "$(docker ps --all --quiet --filter label=com.docker.compose.service=postgres)" ]; then break; fi
  sleep 0.05
done
docker run --detach --name intruder --network none --entrypoint sleep   --volume ${RESTORED}:/var/lib/postgresql:ro ${POSTGRES_IMAGE} 60 >/dev/null
for i in $(seq 1 2400); do
  if [ -f /tmp/start.status ]; then break; fi
  sleep 0.1
done
test -f /tmp/start.status || { echo "start did not finish"; exit 1; }
cat /tmp/start.status`
      const result = host.run(script, true)
      assert.equal(result.status, 0, `${result.stderr}\n${result.stdout}`)
      assert.notEqual(result.stdout.trim(), "0", "the unit must fail")
      assert.equal(
        host.run("docker inspect --format '{{.State.Running}}' intruder").stdout,
        "false",
        "the intruder is stopped"
      )
      const journal = host.run(
        "journalctl --no-pager --output cat --unit portfolio.service | tail -20"
      ).stdout
      assert.match(
        journal,
        /unexpected container\(s\) mount portfolio-restored and were stopped: intruder/
      )
      assert.equal(host.database(), "restored", "the expected database keeps serving")
      host.run("docker rm --force intruder >/dev/null 2>&1 || true")
    })
  })
})
