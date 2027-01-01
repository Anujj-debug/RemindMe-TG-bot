import { Store, Reminder } from "../storage"

type Send = (job: Reminder, delayed: boolean) => Promise<unknown>

export class Scheduler {
  private active?: Promise<void>
  private timer?: NodeJS.Timeout
  private stopping = false
  private pausedUntil = 0
  constructor(private store: Store, private send: Send, private clock = Date.now) {}

  start() {
    if (this.timer) return
    const check = () => this.tick().catch(() => console.error("Scheduler storage error. Will retry."))
    this.timer = setInterval(check, 5000)
    void check()
  }
  async stop() {
    this.stopping = true
    clearInterval(this.timer)
    await this.active
  }
  tick() {
    return this.active ??= this.run().finally(() => { this.active = undefined })
  }
  private async run() {
    if (this.clock() < this.pausedUntil) return
    for (let i = 0; i < 25 && !this.stopping; i++) {
      const job = await this.store.claim(this.clock())
      if (!job) break
      try {
        await this.send(job, this.clock() - job.remindAt >= 10_000 || job.attempts > 0)
      } catch (error) {
        const response = (error as { response?: { error_code?: number, parameters?: { retry_after?: number } } })?.response
        const backoff = Math.min(3600, 15 * 2 ** Math.min(job.attempts, 8))
        const seconds = Math.max(backoff, response?.parameters?.retry_after ?? 0,
          response?.error_code === 403 ? 86400 : 0)
        await this.store.finish(job, this.clock() + seconds * 1000)
        console.warn("Notification failed. Retry scheduled.")
        if (response?.error_code === 429) {
          this.pausedUntil = this.clock() + (response.parameters?.retry_after ?? 15) * 1000
          break
        }
        continue
      }
      // A disk failure after delivery must not be treated as an API failure.
      await this.store.finish(job)
    }
  }
}
