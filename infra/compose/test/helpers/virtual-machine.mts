// A disposable virtual machine with a kernel of its own, inside a container without network, for what only
// another boot proves (Spec 004, 8.5, B2, T44). With KVM it takes seconds. Without it the same proof runs by
// emulation, with longer limits: it is never skipped, and the lack of KVM alone does not fail it.
import { existsSync } from "node:fs"

import { docker, waitFor } from "./fixture.mts"
import { SystemdMachine } from "./systemd-machine.mts"

export const MACHINES = { kvm: 1, emulation: 8 } as const
export type Acceleration = keyof typeof MACHINES

const KVM = "/dev/kvm"
const SSH = [
  ...["ssh", "-i", "/root/key", "-p", "2222", "-o", "StrictHostKeyChecking=no"],
  ...["-o", "UserKnownHostsFile=/dev/null", "-o", "LogLevel=ERROR", "-o", "ConnectTimeout=30"],
  ...["-o", "ServerAliveInterval=15", "root@127.0.0.1"],
]

export class VirtualMachine extends SystemdMachine {
  acceleration: Acceleration = "emulation"
  private readonly emulated: boolean

  // `emulated` does not look for KVM, so that the other way is proved too where there is one.
  constructor(purpose: string, emulated: boolean) {
    super(purpose, "virtual-machine", emulated || !existsSync(KVM) ? [] : ["--device", KVM])
    this.emulated = emulated
  }

  protected override shell(): readonly string[] {
    return [...SSH, "sh", "-eu"]
  }

  private outside(script: string): string {
    return docker(["exec", this.name, "sh", "-euc", script], { timeout: 300_000 }).stdout.trim()
  }

  override async start(): Promise<void> {
    this.build()
    docker([
      ...["run", "--detach", "--init", "--name", this.name, "--network", "none", ...this.options],
      ...["--entrypoint", "sleep", this.image, "infinity"],
    ])
    // The key and the identity of the machine are of this run only.
    this.outside(`
ssh-keygen -q -t ed25519 -N '' -f /root/key
cd /guest
mkdir -p dev proc run sys tmp root/.ssh etc/systemd/network
chmod 700 root/.ssh
cp /root/key.pub root/.ssh/authorized_keys
tr -d - < /proc/sys/kernel/random/uuid > etc/machine-id
echo guest > etc/hostname
printf '[Match]\\nName=eth0\\n[Network]\\nAddress=10.0.2.15/24\\n' > etc/systemd/network/10-eth0.network
cp boot/vmlinuz-* /root/kernel
cp boot/initrd.img-* /root/initrd
mke2fs -q -t ext4 -d /guest /root/disk 6G`)
    this.power()
    // QEMU takes the first one that works, and says which.
    const told = this.outside(`python3 - <<'PY'
import socket
with socket.socket(socket.AF_UNIX) as monitor:
    monitor.settimeout(30)
    monitor.connect("/root/monitor")
    monitor.sendall(b"info kvm\\n")
    said = b""
    while b"kvm support:" not in said:
        said += monitor.recv(4096)
print(said.decode(errors="replace"))
PY`)
    this.acceleration = /kvm support: enabled/.test(told) ? "kvm" : "emulation"
    this.limit = 300_000 * MACHINES[this.acceleration]
    await this.boots()
  }

  private power(): void {
    const accelerators = this.emulated ? ["tcg"] : ["kvm", "tcg"]
    this.outside(`
rm -f /root/monitor /root/pid
qemu-system-x86_64 -daemonize -pidfile /root/pid -display none -vga none \\
  ${accelerators.map((name) => `-accel ${name}`).join(" ")} -machine q35 -cpu max -smp 2 -m 2048 \\
  -kernel /root/kernel -initrd /root/initrd \\
  -append 'root=/dev/vda rw console=ttyS0 net.ifnames=0 init=/lib/systemd/systemd systemd.firstboot=off' \\
  -drive file=/root/disk,if=virtio,format=raw,cache=writeback \\
  -netdev user,id=own,restrict=on,hostfwd=tcp:127.0.0.1:2222-:22 \\
  -device virtio-net-pci,netdev=own,romfile= -device virtio-rng-pci \\
  -serial file:/root/console -monitor unix:/root/monitor,server=on,wait=off`)
  }

  bootId(): string {
    return this.run("cat /proc/sys/kernel/random/boot_id").stdout
  }

  // Waits for the end of a boot that is not the one before, and gives its identifier and its seconds.
  private async boots(before = ""): Promise<{ boot: string; took: number }> {
    const began = Date.now()
    try {
      const boot = await waitFor(
        () => {
          const { stdout } = this.run(
            "cat /proc/sys/kernel/random/boot_id; systemctl is-system-running",
            true
          )
          const [boot = "", state = ""] = stdout.split("\n")
          return boot !== before && /^(?:running|degraded)$/.test(state) ? boot : undefined
        },
        180_000 * MACHINES[this.acceleration],
        `the boot of the virtual machine by ${this.acceleration}`
      )
      return { boot, took: (Date.now() - began) / 1_000 }
    } catch (error) {
      const console = this.outside("tail -n 60 /root/console")
      throw new Error(`${(error as Error).message}\n${console}`, { cause: error })
    }
  }

  async reboot(): Promise<{ boot: string; took: number }> {
    const before = this.bootId()
    // The connection may end before its answer.
    this.run("systemctl reboot", true)
    return this.boots(before)
  }

  // What was not on the disk is lost, as the memory of the machine is.
  async powerCut(): Promise<{ boot: string; took: number }> {
    const before = this.bootId()
    this.outside(
      "kill -9 $(cat /root/pid); while kill -0 $(cat /root/pid) 2>/dev/null; do sleep 0.1; done"
    )
    this.power()
    return this.boots(before)
  }

  override copyTree(): void {
    docker(["cp", `${this.tree}/.`, `${this.name}:/root/tree`])
    this.outside(
      `tar -C /root/tree --owner=0 --group=0 -c . | ${SSH.join(" ")} tar -x -C / --no-overwrite-dir`
    )
  }
}
