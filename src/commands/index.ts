import { Context, Markup, Telegraf } from "telegraf"
import { randomBytes } from "node:crypto"
import { Reminder, Store } from "../storage"
import { display, parse, remaining, timezone } from "../services/parser"

export const commands = [
  ["start","Welcome and quick actions"], ["help","Examples and instructions"],
  ["remind","Schedule a task"], ["list","View pending reminders"],
  ["delete","Delete one reminder"], ["edit","Change a task and time"],
  ["clear","Clear all your reminders"], ["timezone","View or change your timezone"],
  ["about","About RemindMe"]
].map(([command, description]) => ({ command, description }))

const help = [
  "Schedule a reminder",
  "/remind 5m Drink water",
  "/remind 24h Submit the form",
  "/remind tomorrow 9am Attend lecture",
  "/remind 2030-02-15 18:30 Submit project",
  "Remind me next Monday at 5 PM to attend a meeting.",
  "Use m, h, d, w, mo or y for minutes through years. Next Monday means the first Monday after today.",
  "",
  "/list — see IDs and manage pending tasks",
  "/edit ID 2h Updated task",
  "/delete ID — confirm before deleting",
  "/clear — remove all your reminders, including history",
  "/timezone Asia/Kolkata — change local time",
  "/start — main menu · /about — privacy",
  "Send /cancel to exit a prompt."
].join("\n")
const prompt = "Send a time and task, for example 30m Call home or tomorrow 9am Study."
const stale = "That reminder is unavailable, changed or being sent. Try /list."
const button = Markup.button.callback
const keyboard = Markup.inlineKeyboard
const home = keyboard([[button("Create reminder","new"), button("View reminders","list:0")]])
const key = (r: Reminder) => r.id + ":" + r.revision

function card(r: Reminder, zone: string) {
  return [r.task, display(r.remindAt, zone), remaining(r.remindAt - Date.now()), "ID " + r.id].join("\n")
}
function controls(r: Reminder, page?: number, count = 0) {
  const k = key(r)
  const rows = [
    [button("Edit","edit:"+k), button("Delete","delete:"+k), button("Mark as done","done:"+k)],
    [5,15,30].map(m => button("Snooze "+m+"m","s"+m+":"+k))
  ]
  if (page !== undefined && count > 1) {
    const nav = []
    if (page > 0) nav.push(button("Previous","list:"+(page-1)))
    if (page+1 < count) nav.push(button("Next","list:"+(page+1)))
    rows.push(nav)
  }
  return keyboard(rows)
}

export function notify(bot: Telegraf, store: Store, r: Reminder, delayed: boolean) {
  const text = (delayed ? "Delayed reminder" : "Reminder") + "\n" + r.task + "\n" +
    display(r.remindAt, store.zone(r.chatId)) + "\nID " + r.id
  // Telegraf types the older abort-controller shim. Its HTTP client
  // also accepts Node's native AbortSignal at runtime.
  type Options = NonNullable<Parameters<typeof bot.telegram.callApi>[2]>
  const signal = AbortSignal.timeout(30_000) as unknown as Options["signal"]
  return bot.telegram.callApi("sendMessage", {
    chat_id: r.chatId, text, ...controls(r), link_preview_options: { is_disabled: true }
  }, { signal })
}

type Prompt = { until: number, id: string, revision: number }
type Confirmation = { until: number, token: string, snapshot: string }
const expiry = () => Date.now() + 5*60_000

export function register(bot: Telegraf, store: Store) {
  const edits = new Map<number, Prompt>()
  const clears = new Map<number, Confirmation>()
  const deletes = new Map<number, Confirmation>()
  const cleanup = setInterval(() => {
    for (const map of [edits, clears, deletes]) {
      for (const [chat, entry] of map) if (entry.until <= Date.now()) map.delete(chat)
    }
  }, 60_000)
  cleanup.unref()

  // Process each chat's messages in order, even within one polling batch.
  const queues = new Map<number, Promise<void>>()
  bot.use(async (ctx, next) => {
    const chat = ctx.chat?.id
    if (ctx.callbackQuery) await ctx.answerCbQuery().catch(() => {})
    if (!chat || ctx.chat?.type !== "private" || chat !== ctx.from?.id) return
    const previous = queues.get(chat) ?? Promise.resolve()
    const current = previous.then(async () => { await next() }).catch(async () => {
      console.error("Request failed.")
      await ctx.reply("Could not complete that request. Check /list before trying again.").catch(() => {})
    })
    queues.set(chat, current)
    try { await current } finally { if (queues.get(chat) === current) queues.delete(chat) }
  })

  function list(ctx: Context, chat: number, page = 0) {
    const rows = store.list(chat)
    if (!rows.length) return ctx.reply("No pending reminders.", home)
    page = Math.min(page, rows.length - 1)
    const r = rows[page]
    const text = "Pending " + (page+1) + " of " + rows.length + "\n\n" + card(r, store.zone(chat))
    const options = { ...controls(r,page,rows.length), link_preview_options: { is_disabled: true } }
    return ctx.callbackQuery ? ctx.editMessageText(text, options) : ctx.reply(text, options)
  }

  function ask(ctx: Context, r: Reminder, action: string) {
    if (action === "edit") {
      edits.set(r.chatId, { id: r.id, revision: r.revision, until: expiry() })
      return ctx.reply("Editing " + r.id + ". " + prompt + " Use /cancel to stop.")
    }
    const token = randomBytes(8).toString("hex")
    deletes.set(r.chatId, { token, snapshot: key(r), until: expiry() })
    return ctx.reply("Delete this reminder?\n" + card(r,store.zone(r.chatId)), {
      ...keyboard([[button("Delete","confirm:"+token),button("Cancel","cancel")]]),
      link_preview_options: { is_disabled: true }
    })
  }

  async function schedule(ctx: Context, chat: number, text: string, edit?: Prompt) {
    const zone = store.zone(chat)
    const result = parse(text, zone)
    if ("error" in result) return ctx.reply(result.error)
    const r = edit ? await store.change(chat, edit.id, edit.revision, result) : await store.create(chat, result)
    edits.delete(chat)
    if (!r) return ctx.reply(stale)
    return ctx.reply((edit ? "Updated" : "Scheduled") + "\n" + card(r,zone), {
      ...controls(r), link_preview_options: { is_disabled: true }
    })
  }

  bot.on("text", async ctx => {
    const chat = ctx.chat.id
    const text = ctx.message.text.trim()
    if (!text.startsWith("/")) {
      const edit = edits.get(chat)
      if (edit && edit.until <= Date.now()) {
        edits.delete(chat)
        return ctx.reply("Edit expired. Use /edit again.")
      }
      return schedule(ctx, chat, text, edit)
    }
    edits.delete(chat)
    const match = /^\/(\w+)(?:@(\w+))?(?:\s+([\s\S]*))?$/.exec(text)
    if (!match || (match[2] && match[2].toLowerCase() !== ctx.me.toLowerCase())) return
    const cmd = match[1].toLowerCase()
    const args = match[3] ?? ""
    switch (cmd) {
      case "start":
        return ctx.reply("Welcome to RemindMe, " + ctx.from.first_name +
          "!\nTry /remind 5m Drink water or send a time and task.\nTimezone: " + store.zone(chat) + "\nSee /help for examples.", home)
      case "help": return ctx.reply(help, home)
      case "about": return ctx.reply("RemindMe · @RemindMeAPBot\nPrivate-chat reminders stored on the bot host. The operator can read stored tasks. /clear removes your reminders. Delivery requires the bot to be online.")
      case "cancel":
        clears.delete(chat)
        deletes.delete(chat)
        return ctx.reply("Prompt cancelled.")
      case "list": return list(ctx,chat)
      case "remind": return args ? schedule(ctx, chat, args) : ctx.reply(prompt)
      case "timezone": {
        if (!args) return ctx.reply("Current timezone: " + store.zone(chat) + "\nTry /timezone Europe/London or /timezone UTC.")
        const zone = timezone(args)
        if (!zone) return ctx.reply("Use an IANA timezone such as Asia/Kolkata, Europe/London or UTC.")
        await store.setZone(chat, zone)
        return ctx.reply("Timezone set to " + zone + ". Existing reminders keep their scheduled instant.")
      }
      case "edit":
      case "delete": {
        if (!args) return list(ctx,chat)
        const [id, ...rest] = args.split(/\s+/)
        const r = store.get(chat,id)
        if (!r || r.status !== "pending") return ctx.reply(stale)
        if (cmd === "edit" && rest.length) return schedule(ctx,chat,rest.join(" "),{ ...r, until: expiry() })
        if (cmd === "delete" && rest.length) return ctx.reply("Use /delete ID.")
        return ask(ctx,r,cmd)
      }
      case "clear": {
        const snapshot = store.snapshot(chat)
        if (!snapshot) return ctx.reply("No reminders to clear.")
        const token = randomBytes(8).toString("hex")
        clears.set(chat,{ snapshot, token, until: expiry() })
        return ctx.reply("Delete all your reminders, including completed ones?",keyboard([
          [button("Delete all","clear:"+token),button("Cancel","cancel")]
        ]))
      }
      default: return ctx.reply("Unknown command. See /help.")
    }
  })

  bot.on("callback_query", async ctx => {
    if (!("data" in ctx.callbackQuery) || !ctx.chat) return
    const chat = ctx.chat.id
    let data = ctx.callbackQuery.data
    edits.delete(chat)
    if (data === "new") return ctx.reply(prompt)
    if (/^list:\d{1,9}$/.test(data)) return list(ctx,chat,Number(data.slice(5)))
    if (data === "cancel") {
      clears.delete(chat)
      deletes.delete(chat)
      return ctx.editMessageText("Cancelled.")
    }
    if (data.startsWith("confirm:")) {
      const confirm = deletes.get(chat)
      if (!confirm || confirm.token !== data.slice(8) || confirm.until <= Date.now())
        return ctx.reply("Confirmation expired. Use /delete again.")
      deletes.delete(chat)
      data = "confirm:" + confirm.snapshot
    }
    if (data.startsWith("clear:")) {
      const confirm = clears.get(chat)
      if (!confirm || confirm.token !== data.slice(6) || confirm.until <= Date.now())
        return ctx.reply("Confirmation expired. Use /clear again.")
      clears.delete(chat)
      const ok = await store.clear(chat,confirm.snapshot)
      return ctx.editMessageText(ok ? "All reminders deleted." : "Your reminders changed or are being sent. Use /clear again.")
    }
    const match = /^(edit|delete|confirm|done|s5|s15|s30):([a-f0-9]{12}):(\d+)$/.exec(data)
    if (!match) return ctx.reply(stale)
    const [,action,id,version] = match
    const r = store.get(chat,id)
    if (!r || r.revision !== Number(version) || r.status === "done") return ctx.reply(stale)
    if (action === "edit" || action === "delete") return ask(ctx,r,action)
    const change = action === "confirm" ? "delete" : action === "done" ? "done" :
      { task: r.task, remindAt: Date.now() + Number(action.slice(1))*60_000 }
    const result = await store.change(chat,id,r.revision,change)
    if (!result) return ctx.reply(stale)
    if (action === "confirm") return ctx.editMessageText("Reminder deleted.")
    if (action === "done") return ctx.editMessageText("Marked as done.")
    return ctx.editMessageText("Snoozed\n" + card(result,store.zone(chat)), {
      ...controls(result), link_preview_options: { is_disabled: true }
    })
  })
  return async () => {
    clearInterval(cleanup)
    await Promise.all(queues.values())
  }
}
