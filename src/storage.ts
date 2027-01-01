import { mkdir, open, readFile, rename, unlink } from "node:fs/promises"
import { join } from "node:path"
import { randomBytes, randomUUID } from "node:crypto"
import { DEFAULT_ZONE, timezone } from "./services/parser"

export type Schedule = { task: string, remindAt: number }
export type Reminder = Schedule & {
  id: string
  chatId: number
  createdAt: number
  status: "pending" | "completed" | "done"
  revision: number
  attempts: number
  retryAt: number
  leaseUntil: number
}
type Users = Record<string, string>

async function write(file: string, data: unknown) {
  const temp = file + "." + randomUUID() + ".tmp"
  try {
    const handle = await open(temp, "wx", 0o600)
    try {
      await handle.writeFile(JSON.stringify(data, null, 2) + "\n")
      await handle.sync()
    } finally { await handle.close() }
    await rename(temp, file)
  } catch (error) {
    await unlink(temp).catch(() => {})
    throw error
  }
}

async function read(file: string, initial: unknown) {
  try { return JSON.parse((await readFile(file, "utf8")).replace(/^\uFEFF/, "")) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
    await write(file, initial)
    return initial
  }
}

function valid(r: Reminder) {
  return r && typeof r.id === "string" && /^[a-f0-9]{12}$/.test(r.id) &&
    Number.isSafeInteger(r.chatId) && r.chatId > 0 &&
    typeof r.task === "string" && r.task.length > 0 && r.task.length <= 500 &&
    ["pending","completed","done"].includes(r.status) &&
    [r.createdAt,r.remindAt,r.revision,r.attempts,r.retryAt,r.leaseUntil]
      .every(n => Number.isSafeInteger(n) && n >= 0 && n < 8640000000000000)
}

export class Store {
  private rows: Reminder[] = []
  private users: Users = {}
  private tail = Promise.resolve()
  constructor(private dir = "data") {}

  async init() {
    await mkdir(this.dir, { recursive: true })
    const rows = await read(join(this.dir, "reminders.json"), [])
    const users = await read(join(this.dir, "users.json"), {})
    if (!Array.isArray(rows) || !rows.every(valid) || new Set(rows.map(r => r.id)).size !== rows.length ||
        !users || typeof users !== "object" || Array.isArray(users) ||
        !Object.entries(users).every(([id, z]) => /^\d+$/.test(id) && typeof z === "string" && timezone(z)))
      throw new Error("Invalid data files")
    this.rows = rows
    this.users = users
  }

  // Only one read-modify-write transaction at a time. A failed write
  // leaves the last committed snapshot intact and does not break the queue.
  private queue<T>(work: () => Promise<T>) {
    const result = this.tail.then(work)
    this.tail = result.then(() => {}, () => {})
    return result
  }
  flush() { return this.tail }
  zone(chat: number) { return this.users[chat] ?? DEFAULT_ZONE }
  setZone(chat: number, zone: string) {
    return this.queue(async () => {
      if (!timezone(zone)) throw new Error("Invalid timezone")
      const users = { ...this.users, [chat]: zone }
      await write(join(this.dir, "users.json"), users)
      this.users = users
    })
  }
  list(chat: number) {
    return this.rows.filter(r => r.chatId === chat && r.status === "pending")
      .sort((a,b) => a.remindAt - b.remindAt).map(r => ({ ...r }))
  }
  get(chat: number, id: string) {
    const row = this.rows.find(r => r.chatId === chat && r.id === id)
    return row && { ...row }
  }
  private async save(rows: Reminder[]) {
    await write(join(this.dir, "reminders.json"), rows)
    this.rows = rows
  }
  create(chatId: number, schedule: Schedule) {
    return this.queue(async () => {
      let id: string
      do { id = randomBytes(6).toString("hex") } while (this.rows.some(r => r.id === id))
      const row: Reminder = { ...schedule, id, chatId, createdAt: Date.now(),
        status: "pending", revision: 0, attempts: 0, retryAt: 0, leaseUntil: 0 }
      if (!valid(row) || row.remindAt <= row.createdAt) throw new Error("Invalid reminder")
      await this.save([...this.rows, row])
      return { ...row }
    })
  }
  // A button refers to one version of one user's reminder.
  change(chat: number, id: string, revision: number, action: "delete" | "done" | Schedule) {
    return this.queue(async () => {
      const row = this.get(chat, id)
      if (!row || row.revision !== revision || row.leaseUntil > Date.now() || row.status === "done") return
      if (action === "delete") {
        await this.save(this.rows.filter(r => r.id !== id))
        return row
      }
      if (action === "done") row.status = "done"
      else {
        if (action.remindAt <= Date.now()) return
        row.task = action.task
        row.remindAt = action.remindAt
        row.status = "pending"
        row.retryAt = row.attempts = 0
      }
      row.leaseUntil = 0
      row.revision++
      if (!valid(row)) return
      await this.save(this.rows.map(r => r.id === id ? row : r))
      return { ...row }
    })
  }
  clear(chat: number, snapshot: string) {
    return this.queue(async () => {
      const mine = this.rows.filter(r => r.chatId === chat)
      if (snapshot !== this.snapshot(chat) || mine.some(r => r.leaseUntil > Date.now())) return false
      await this.save(this.rows.filter(r => r.chatId !== chat))
      return true
    })
  }
  snapshot(chat: number) {
    return this.rows.filter(r => r.chatId === chat).map(r => r.id + "." + r.revision).join(",")
  }

  // Persist a short reservation before calling Telegram. After a crash
  // another run can reclaim the job when this reservation expires.
  claim(now: number) {
    return this.queue(async () => {
      const next = this.rows.filter(r => r.status === "pending" && r.remindAt <= now &&
        r.retryAt <= now && r.leaseUntil <= now).sort((a,b) => a.remindAt - b.remindAt)[0]
      if (!next) return
      const row = { ...next, leaseUntil: now + 120_000 }
      await this.save(this.rows.map(r => r === next ? row : r))
      return { ...row }
    })
  }
  finish(job: Reminder, retryAt?: number) {
    return this.queue(async () => {
      const row = this.get(job.chatId, job.id)
      if (!row || row.revision !== job.revision || row.leaseUntil !== job.leaseUntil) return
      row.leaseUntil = 0
      if (retryAt === undefined) {
        row.status = "completed"
        row.retryAt = 0
      } else {
        row.attempts++
        row.retryAt = retryAt
      }
      await this.save(this.rows.map(r => r.id === job.id ? row : r))
    })
  }
}
