export const DEFAULT_ZONE = "Asia/Kolkata"
const minute = 60_000
const day = 1440 * minute

export function timezone(input: string) {
  if (!/^(UTC|[a-z_+-]+(?:\/[\w+-]+)+)$/i.test(input) || input.length > 80) return
  try {
    new Intl.DateTimeFormat("en", { timeZone: input })
    return input
  } catch { return }
}

export function display(time: number, zone: string) {
  return new Intl.DateTimeFormat("en-GB", {
    timeZone: zone, dateStyle: "medium", timeStyle: "short"
  }).format(time) + " (" + zone + ")"
}

export function remaining(ms: number) {
  if (ms <= 0) return "Due now"
  const total = Math.ceil(ms / minute)
  const parts = [Math.floor(total / 1440), Math.floor(total / 60) % 24, total % 60]
  return "In " + parts.map((v,i) => v ? v + ["d","h","m"][i] : "").filter(Boolean).join(" ")
}

// Represent local clock fields as a UTC number so calendar arithmetic
// is independent of the computer's own timezone.
function localClock(timestamp: number, zone: string) {
  const formatter = new Intl.DateTimeFormat("en-GB", {
    timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hourCycle: "h23"
  })
  const fields = Object.fromEntries(formatter.formatToParts(timestamp).map(p => [p.type, Number(p.value)]))
  return Date.UTC(fields.year, fields.month - 1, fields.day, fields.hour, fields.minute)
}

function toUTC(local: number, zone: string) {
  // Try both sides of a daylight-saving transition. Zero or two valid
  // answers means this local time is skipped or repeated.
  const offsets = new Set([-day, 0, day].map(delta =>
    localClock(local + delta, zone) - (local + delta)))
  const matches = [...offsets].map(offset => local - offset)
    .filter(t => localClock(t, zone) === local)
  return matches.length === 1 ? matches[0] : undefined
}

type Parsed = { task: string, remindAt: number } | { error: string }
const usage = "What date, time and task did you mean? Try 30m Call home, tomorrow 9am Study or YYYY-MM-DD 18:30 Submit project."
const weekdays = ["sunday","monday","tuesday","wednesday","thursday","friday","saturday"]

export function parse(input: string, zone: string, now = Date.now()): Parsed {
  const text = input.trim().replace(/^remind me\s+/i, "").replace(/^in\s+/i, "")
  const duration = /^(\d{1,10})\s*(m|min|mins|minutes?|h|hrs?|hours?|d|days?|w|weeks?|mo|months?|y|years?)\s+(.+)$/i.exec(text)
  let remindAt: number | undefined
  let task: string
  if (duration) {
    const count = Number(duration[1])
    const unit = duration[2].toLowerCase()
    if (!count || count > 5e9) return { error: "Choose a positive duration within year 9999." }
    task = duration[3]
    if (unit.startsWith("mo") || unit.startsWith("y")) {
      const date = new Date(localClock(now, zone))
      const originalDay = date.getUTCDate()
      date.setUTCDate(1)
      date.setUTCMonth(date.getUTCMonth() + count * (unit.startsWith("y") ? 12 : 1))
      if (!(date.getUTCFullYear() <= 9999)) return { error: "Choose a date within year 9999." }
      date.setUTCMonth(date.getUTCMonth() + 1, 0)
      date.setUTCDate(Math.min(originalDay, date.getUTCDate()))
      remindAt = toUTC(date.getTime(), zone)
      if (remindAt !== undefined) remindAt += now % minute
    } else {
      const factor = unit.startsWith("w") ? 7*day : unit.startsWith("d") ? day :
        unit.startsWith("h") ? 60*minute : minute
      remindAt = now + count * factor
    }
  } else {
    const match = /^(today|tomorrow|next [a-z]+|\d{4}-\d{2}-\d{2})\s+(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\s+(.+)$/i.exec(text)
    if (!match) return { error: usage }
    const date = match[1].toLowerCase()
    let hour = Number(match[2])
    const minutes = Number(match[3] ?? 0)
    const period = match[4]?.toLowerCase()
    if (minutes > 59 || (period ? hour < 1 || hour > 12 : !match[3] || hour > 23))
      return { error: "What time did you mean? Use 9 AM or 21:00." }
    if (period) hour = hour % 12 + (period === "pm" ? 12 : 0)
    let midnight = Math.floor(localClock(now, zone) / day) * day
    if (date === "tomorrow") midnight += day
    else if (date.startsWith("next ")) {
      const target = weekdays.indexOf(date.slice(5))
      if (target < 0) return { error: usage }
      midnight += ((target - new Date(midnight).getUTCDay() + 7) % 7 || 7) * day
    } else if (date !== "today") {
      midnight = Date.parse(date + "T00:00:00Z")
      if (!Number.isFinite(midnight) || new Date(midnight).toISOString().slice(0,10) !== date)
        return { error: "Please enter a valid calendar date (YYYY-MM-DD)." }
    }
    remindAt = toUTC(midnight + (hour*60 + minutes)*minute, zone)
    task = match[5]
  }
  task = task.trim().replace(/^to(?:\s+|$)/i, "")
  if (!task || task.length > 500 || /[\u0000-\u001f]/.test(task))
    return { error: "Include a single-line task of 1–500 characters." }
  if (/^(?:in\s+)?\d+\s*(?:[mhdwy]|hours?|minutes?|days?|weeks?|months?|years?)\b|^at\s+\d/i.test(task))
    return { error: "Use one duration or one exact date and time. What time should I use?" }
  if (remindAt === undefined) return { error: "That local time is skipped or repeated by a clock change. Choose another time or use a duration." }
  if (remindAt <= now || !(new Date(remindAt).getUTCFullYear() <= 9999))
    return { error: "Choose a future time within year 9999." }
  return { task, remindAt }
}
