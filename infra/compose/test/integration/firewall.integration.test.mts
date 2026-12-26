// Real nftables validation of infra/firewall/portfolio.nft in a disposable network namespace
// (Compose job; Spec 004, 3.1 and review round 1). The container is the isolated netns; no host
// firewall state is touched.
import assert from "node:assert/strict"
import { readFileSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { describe, it } from "node:test"

import { docker, removeDirectory, sandbox } from "../helpers/fixture.mts"

const ROOT = resolve(import.meta.dirname, "../../../..")
const RULES = join(ROOT, "infra/firewall/portfolio.nft")
const NFT_DOCKERFILE = join(ROOT, "infra/compose/test/fixtures/nft/Dockerfile")
const IMAGE = `portfolio-p3m-nft-test:${process.pid}`

const runNft = (
  directory: string,
  script: string,
  options: { packets?: boolean } = {}
): { status: number | null; stdout: string; stderr: string } =>
  docker(
    [
      "run",
      "--rm",
      "--network",
      "none",
      ...(options.packets
        ? ["--sysctl", "net.ipv4.ip_forward=1", "--cap-add", "SYS_ADMIN", "--cap-add", "NET_RAW"]
        : []),
      "--cap-add",
      "NET_ADMIN",
      "-v",
      `${directory}:/rules`,
      "--entrypoint",
      "sh",
      IMAGE,
      "-c",
      script,
    ],
    { allowFailure: true, timeout: 90_000 }
  )

describe(
  "firewall ruleset and atomic reload in a disposable netns (T02/T07/T44)",
  {
    timeout: 180_000,
  },
  () => {
    it("passes nft -c, replaces the table atomically, removes deleted destinations and is idempotent", () => {
      docker(["build", "-t", IMAGE, "-f", NFT_DOCKERFILE, dirname(NFT_DOCKERFILE)])
      const directory = sandbox("nft-rules")
      try {
        const source = readFileSync(RULES, "utf8")
        writeFileSync(join(directory, "portfolio.nft"), source)
        const removedDestination = "159.69.66.229/32"
        assert.ok(source.includes(removedDestination))
        writeFileSync(
          join(directory, "modified.nft"),
          source.replace(`      ${removedDestination}, `, "")
        )
        writeFileSync(join(directory, "broken.nft"), `${source}\nthis is not nft syntax\n`)

        const result = runNft(
          directory,
          [
            "set -eu",
            "nft -c -f /rules/portfolio.nft",
            "nft -f /rules/portfolio.nft",
            "nft list ruleset > /rules/first.rules",
            "nft -f /rules/portfolio.nft",
            "nft list ruleset > /rules/second.rules",
            "cmp /rules/first.rules /rules/second.rules",
            "nft -f /rules/modified.nft",
            "nft list ruleset > /rules/modified.rules",
            "if grep -q '159.69.66.229' /rules/modified.rules; then exit 11; fi",
            "if [ \"$(grep -c 'table inet portfolio {' /rules/modified.rules)\" != 1 ]; then exit 12; fi",
            "nft -f /rules/broken.nft >/dev/null 2>&1 && exit 13 || true",
            "nft list ruleset > /rules/after-broken.rules",
            "nft -f /rules/portfolio.nft",
            "nft list ruleset > /rules/restored.rules",
            "cmp /rules/first.rules /rules/restored.rules",
          ].join("\n")
        )
        assert.equal(result.status, 0, `${result.stderr}\n${result.stdout}`)
        const restored = readFileSync(join(directory, "restored.rules"), "utf8")
        assert.equal((restored.match(/table inet portfolio \{/g) ?? []).length, 1)
        assert.equal((restored.match(/chain input \{/g) ?? []).length, 1)
        const broken = readFileSync(join(directory, "after-broken.rules"), "utf8")
        assert.equal(broken, readFileSync(join(directory, "modified.rules"), "utf8"))
      } finally {
        removeDirectory(directory)
        docker(["rmi", "-f", IMAGE], { allowFailure: true })
      }
    })

    it("rejects syntactically invalid mutations with nft -c", () => {
      docker(["build", "-t", IMAGE, "-f", NFT_DOCKERFILE, dirname(NFT_DOCKERFILE)])
      const directory = sandbox("nft-invalid")
      try {
        const source = readFileSync(RULES, "utf8")
        writeFileSync(join(directory, "portfolio.nft"), source)
        writeFileSync(
          join(directory, "invalid.nft"),
          source.replace("chain input {", "chain input")
        )
        const result = runNft(
          directory,
          "nft -c -f /rules/portfolio.nft && ! nft -c -f /rules/invalid.nft"
        )
        assert.equal(result.status, 0, `${result.stderr}\n${result.stdout}`)
      } finally {
        removeDirectory(directory)
        docker(["rmi", "-f", IMAGE], { allowFailure: true })
      }
    })
    it("allows and denies real packets across input, output and forward paths in disposable netns", () => {
      docker(["build", "-t", IMAGE, "-f", NFT_DOCKERFILE, dirname(NFT_DOCKERFILE)])
      const directory = sandbox("nft-packets")
      try {
        writeFileSync(join(directory, "portfolio.nft"), readFileSync(RULES, "utf8"))
        const connectScript = `
import net from "node:net";
const [host, port] = process.argv.slice(1);
const socket = net.connect({ host, port: Number(port) });
const timer = setTimeout(() => { console.log("timeout"); process.exit(3); }, 800);
socket.on("connect", () => { clearTimeout(timer); socket.destroy(); console.log("connected"); process.exit(0); });
socket.on("error", (error) => { clearTimeout(timer); console.log("error:" + error.code); process.exit(1); });
`
        const serverScript = (port: number) => `
import net from "node:net";
const server = net.createServer((connection) => {
  connection.on("error", () => undefined);
  connection.end("ok");
});
server.listen(${port}, "0.0.0.0", () => console.log("ready"));
`
        const shellQuote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`
        const script = `
set -eu
unshare -n sleep 300 >/dev/null 2>&1 & CLIENT=$!
unshare -n sleep 300 >/dev/null 2>&1 & API_SRC=$!
unshare -n sleep 300 >/dev/null 2>&1 & EGRESS=$!
unshare -n sleep 300 >/dev/null 2>&1 & TARGET=$!
# The PID exists before its namespace: until then a veth moved to it would stay here.
own_ns=$(readlink /proc/self/ns/net)
for pid in $CLIENT $API_SRC $EGRESS $TARGET; do
  i=0
  while [ "$(readlink /proc/$pid/ns/net)" = "$own_ns" ]; do
    i=$((i + 1))
    if [ "$i" -gt 100 ]; then echo "no network namespace for $pid"; exit 91; fi
    sleep 0.1
  done
done
CONNECT=${shellQuote(connectScript)}
SERVER_HOST=${shellQuote(serverScript(8081))}
SERVER_CLIENT=${shellQuote(serverScript(8080))}
SERVER_TARGET=${shellQuote(serverScript(443))}
cleanup() { kill $CLIENT_SRV $TARGET_SRV $HOST_SRV $CLIENT $API_SRC $EGRESS $TARGET 2>/dev/null || true; }
trap cleanup EXIT
setup_ns() {
  pid=$1; hostdev=$2; hostip=$3; nsip=$4; svcip=$5
  ip link add "$hostdev" type veth peer name veth0
  ip link set veth0 netns "$pid"
  nsenter -t "$pid" -n ip link set veth0 name eth0
  ip link set "$hostdev" up
  ip addr add "$hostip/24" dev "$hostdev"
  nsenter -t "$pid" -n ip link set lo up
  nsenter -t "$pid" -n ip link set eth0 up
  if [ -n "$svcip" ]; then
    nsenter -t "$pid" -n ip addr add "$svcip/32" dev eth0
    nsenter -t "$pid" -n ip route add "$hostip/32" dev eth0
    ip route add "$svcip/32" dev "$hostdev"
    nsenter -t "$pid" -n ip route add default via "$hostip" src "$svcip"
  else
    nsenter -t "$pid" -n ip addr add "$nsip/24" dev eth0
    nsenter -t "$pid" -n ip route add default via "$hostip"
  fi
}
setup_ns $CLIENT br-test 10.20.0.1 10.20.0.2 172.30.1.2
setup_ns $API_SRC veth-api 10.20.1.1 10.20.1.2 172.30.1.4
setup_ns $EGRESS veth-egress 10.20.2.1 10.20.2.2 172.30.11.2
setup_ns $TARGET veth-target 10.20.3.1 10.20.3.2 ''
for target_ip in 172.30.1.3 172.30.2.3 172.30.5.3 140.82.112.10 8.8.8.8; do
  nsenter -t "$TARGET" -n ip addr add "$target_ip/32" dev lo
  ip route add "$target_ip/32" dev veth-target
done
node --input-type=module -e "$SERVER_HOST" >/tmp/host-server.log 2>&1 & HOST_SRV=$!
nsenter -t "$CLIENT" -n node --input-type=module -e "$SERVER_CLIENT" >/tmp/client-server.log 2>&1 & CLIENT_SRV=$!
nsenter -t "$TARGET" -n node --input-type=module -e "$SERVER_TARGET" >/tmp/target-server.log 2>&1 & TARGET_SRV=$!
wait_ready() {
  i=0
  while [ "$i" -lt 50 ] && ! grep -q ready "$1" 2>/dev/null; do sleep 0.1; i=$((i + 1)); done
  if ! grep -q ready "$1" 2>/dev/null; then echo "server did not start: $1"; cat "$1" >&2 || true; exit 90; fi
}
wait_ready /tmp/host-server.log
wait_ready /tmp/client-server.log
wait_ready /tmp/target-server.log
connect_host() { node --input-type=module -e "$CONNECT" "$1" "$2"; }
connect_ns() { nsenter -t "$1" -n node --input-type=module -e "$CONNECT" "$2" "$3"; }
probe() {
  label=$1; expectation=$2; shift 2
  if "$@"; then status=0; else status=$?; fi
  if [ "$expectation" = allow ]; then
    if [ "$status" -ne 0 ]; then echo "$label expected allow (status $status)"; exit 1; fi
  else
    if [ "$status" -eq 0 ]; then echo "$label expected deny"; exit 1; fi
  fi
  echo "$label=ok"
}
nft -c -f /rules/portfolio.nft
probe baseline-host-container allow connect_host 172.30.1.2 8080
probe baseline-container-host allow connect_ns "$CLIENT" 10.20.0.1 8081
probe baseline-same-subnet allow connect_ns "$API_SRC" 172.30.1.3 443
probe baseline-cross-subnet allow connect_ns "$API_SRC" 172.30.2.3 443
probe baseline-egress-github allow connect_ns "$EGRESS" 140.82.112.10 443
probe baseline-egress-external allow connect_ns "$EGRESS" 8.8.8.8 443
nft -f /rules/portfolio.nft
probe host-container-denied deny connect_host 172.30.1.2 8080
probe container-host-denied deny connect_ns "$CLIENT" 10.20.0.1 8081
probe same-subnet-allowed allow connect_ns "$API_SRC" 172.30.1.3 443
probe cross-subnet-denied deny connect_ns "$API_SRC" 172.30.2.3 443
probe api-admin-denied deny connect_ns "$API_SRC" 172.30.5.3 443
probe egress-github-allowed allow connect_ns "$EGRESS" 140.82.112.10 443
probe egress-external-denied deny connect_ns "$EGRESS" 8.8.8.8 443
`.trim()
        const result = runNft(directory, script, { packets: true })
        assert.equal(result.status, 0, `${result.stderr}\n${result.stdout}`)
        for (const expected of [
          "baseline-host-container=ok",
          "baseline-container-host=ok",
          "baseline-same-subnet=ok",
          "baseline-cross-subnet=ok",
          "baseline-egress-github=ok",
          "baseline-egress-external=ok",
          "host-container-denied=ok",
          "container-host-denied=ok",
          "same-subnet-allowed=ok",
          "cross-subnet-denied=ok",
          "api-admin-denied=ok",
          "egress-github-allowed=ok",
          "egress-external-denied=ok",
        ]) {
          assert.ok(result.stdout.includes(expected), `missing packet assertion ${expected}`)
        }
      } finally {
        removeDirectory(directory)
        docker(["rmi", "-f", IMAGE], { allowFailure: true })
      }
    })
  }
)
