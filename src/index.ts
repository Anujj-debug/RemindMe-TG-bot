import dotenv from "dotenv"
import { Telegraf } from "telegraf"
import { commands, notify, register } from "./commands"
import { Scheduler } from "./services/scheduler"
import { Store } from "./storage"

dotenv.config({ quiet: true })

async function main() {
  const token = process.env.BOT_TOKEN?.trim()
  if (!token) throw new Error("Missing token")
  const store = new Store()
  await store.init()
  const bot = new Telegraf(token)
  const drain = register(bot, store)
  const scheduler = new Scheduler(store, (job, late) => notify(bot, store, job, late))
  bot.catch(() => console.error("Telegram update failed."))
  await bot.telegram.setMyCommands(commands, { scope: { type: "all_private_chats" } })

  let stopping = false
  function shutdown() {
    stopping = true
    try { bot.stop() } catch {
      // A signal can arrive while Telegraf is still deleting its webhook.
      if (!finished) setTimeout(shutdown, 100).unref()
    }
  }
  let finished = false
  process.once("SIGINT", shutdown)
  process.once("SIGTERM", shutdown)
  try {
    await bot.launch({ allowedUpdates: ["message","callback_query"] }, () => {
      console.log("RemindMe starting long polling.")
      scheduler.start()
    })
  } finally {
    finished = true
    await scheduler.stop()
    await drain()
    await store.flush()
    if (stopping) console.log("RemindMe stopped.")
  }
}

main().catch(() => {
  console.error("Bot stopped. Check BOT_TOKEN, data files, connectivity and other polling instances.")
  process.exitCode = 1
})
