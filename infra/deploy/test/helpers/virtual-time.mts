// Time for the tests of deadlines. It only moves when everything that runs on it is waiting, straight
// to the next moment that somebody waits for: a deadline expires because the awaited thing did not
// happen, never because the machine was slow, and waiting for it costs nothing.
import type { Time } from "../../health.mts"

type Alarm = { readonly at: number; readonly run: () => void }

export class VirtualTime implements Time {
  private moment = 0
  private alarms: Alarm[] = []
  private held = 0
  private scheduled = false
  // Called whenever the time has moved.
  onMove: () => void = () => {}

  now(): number {
    return this.moment
  }

  after(ms: number, run: () => void): () => void {
    const alarm = { at: this.moment + ms, run }
    const later = this.alarms.findIndex(({ at }) => at > alarm.at)
    this.alarms.splice(later < 0 ? this.alarms.length : later, 0, alarm)
    this.schedule()
    return () => (this.alarms = this.alarms.filter((entry) => entry !== alarm))
  }

  sleep(ms: number): Promise<void> {
    return new Promise((resolve) => this.after(ms, resolve))
  }

  // Time stands still during a call to the outside, however long it takes.
  async hold<T>(call: () => Promise<T>): Promise<T> {
    this.held++
    try {
      return await call()
    } finally {
      this.release()
    }
  }

  // For the outside itself, when what it does inside such a call takes time.
  async spend(ms: number): Promise<void> {
    const wasHeld = this.held > 0
    if (wasHeld) this.release()
    await this.sleep(ms)
    if (wasHeld) this.held++
  }

  private release(): void {
    this.held--
    this.schedule()
  }

  private schedule(): void {
    if (this.scheduled) return
    this.scheduled = true
    // Everything that can go on without waiting does so first.
    setImmediate(() => {
      this.scheduled = false
      if (this.held > 0) return
      const next = this.alarms.shift()
      if (!next) return
      this.moment = Math.max(this.moment, next.at)
      this.onMove()
      next.run()
      this.schedule()
    })
  }
}
