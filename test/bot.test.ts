import test, { TestContext } from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, rm, readFile, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Telegram, Telegraf } from "telegraf"
import { Store } from "../src/storage"
import { Scheduler } from "../src/services/scheduler"
import { DEFAULT_ZONE, parse, display, timezone } from "../src/services/parser"
import { register, notify, commands } from "../src/commands"

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(),"remindme-"))
  t.after(() => rm(dir,{recursive:true,force:true}))
  const store = new Store(dir)
  await store.init()
  return { dir, store }
}

const base = Date.parse("2027-01-01T00:00:00Z")
function at(text: string, zone = DEFAULT_ZONE, now = base) {
  const p = parse(text,zone,now)
  assert.ok("remindAt" in p, text)
  return new Date(p.remindAt).toISOString()
}

test("relative and conversational input, clock conversion and long dates", () => {
  for (const [input,minutes] of Object.entries({"5m":5,"2h":120,"24h":1440,"3d":4320,"2w":20160}))
    assert.equal(Date.parse(at(input+" Task")), base+minutes*60000)
  assert.deepEqual(parse("Remind me in 30 minutes to call home.",DEFAULT_ZONE,base),
    { task:"call home.",remindAt:base+1800000 })
  assert.equal(at("tomorrow 9am Attend lecture"),"2027-01-02T03:30:00.000Z")
  assert.equal(at("Remind me tomorrow at 10 AM to study."),"2027-01-02T04:30:00.000Z")
  assert.equal(at("Remind me next Monday at 5 PM to attend a meeting."),"2027-01-04T11:30:00.000Z")
  assert.equal(at("2027-02-15 18:30 Submit project"),"2027-02-15T13:00:00.000Z")
  assert.equal(at("2045-06-01 12:00 Task","America/New_York"),"2045-06-01T16:00:00.000Z")
  assert.equal(at("1mo Task","UTC",Date.parse("2028-01-31T10:00Z")),"2028-02-29T10:00:00.000Z")
  assert.equal(at("10 years Task"),"2037-01-01T00:00:00.000Z")
  assert.match(display(base,DEFAULT_ZONE),/05:30/)
  assert.equal(timezone("Wrong/Place"),undefined)
})

test("rejects invalid, past, ambiguous, skipped and repeated times", () => {
  for (const input of ["0m task","-5h task","1h 30m task","5m","tomorrow 9 task","next monday study",
    "2027-02-30 12:00 task","2026-01-01 12:00 task","tomorrow 25:00 task","tomorrow 13pm task",
    "2027-03-14 02:30 task","2027-11-07 01:30 task","2h "+"x".repeat(501)])
    assert.ok("error" in parse(input,"America/New_York",base),input)
})

test("concurrent writes, ownership, stale changes, clear and restart",async t => {
  const { store, dir } = await fixture(t)
  const rows = await Promise.all(Array.from({length:20},(_,i) =>
    store.create(1+i%2,{task:String(i),remindAt:Date.now()+60000+i})))
  const id = rows[0].id
  assert.equal(store.list(1).length,10)
  assert.equal(store.get(2,id),undefined)
  assert.equal(await store.change(2,id,0,"delete"),undefined)
  assert.equal(await store.change(2,id,0,{task:"other",remindAt:Date.now()+30000}),undefined)
  const snapshot = store.snapshot(1)
  await store.change(1,id,0,{task:"updated",remindAt:Date.now()+30000})
  assert.equal(await store.clear(1,snapshot),false)
  assert.equal(await store.change(1,id,0,"delete"),undefined)
  await store.setZone(1,"Europe/London")
  const restart = new Store(dir)
  await restart.init()
  assert.equal(restart.zone(1),"Europe/London")
  assert.equal(restart.zone(2),DEFAULT_ZONE)
  assert.equal(restart.list(1)[0].task,"updated")
  await restart.change(1,id,1,"delete")
  assert.equal(restart.list(1).length,9)
  assert.ok(await restart.clear(1,restart.snapshot(1)))
  assert.equal(restart.list(2).length,10)
  assert.equal(restart.list(1).length,0)
})

test("bad JSON fails closed without replacing data",async t => {
  const { dir } = await fixture(t)
  const file = join(dir,"reminders.json")
  await writeFile(file,"[")
  await assert.rejects(new Store(dir).init())
  assert.equal(await readFile(file,"utf8"),"[")
})

test("retry after rate limit, restart, overdue delivery and no overlapping sends",async t => {
  const { store,dir } = await fixture(t)
  let now = Date.now()+60000
  const row = await store.create(1,{ task:"Task",remindAt:now })
  await store.create(2,{ task:"Later",remindAt:now+1e12 })
  let calls = 0
  const first = new Scheduler(store,async () => {
    calls++
    throw { response: { error_code:429, parameters:{ retry_after:60 } } }
  },()=>now)
  await Promise.all([first.tick(),first.tick()])
  assert.equal(calls,1)
  assert.equal(store.list(1)[0].attempts,1)
  const restarted = new Store(dir)
  await restarted.init()
  const sent: unknown[] = []
  const next = new Scheduler(restarted,async (r,late) => { sent.push([r.id,late]) },()=>now)
  now += 30000
  await next.tick()
  assert.equal(sent.length,0)
  now += 30000
  await Promise.all([next.tick(),next.tick()])
  await next.tick()
  assert.deepEqual(sent,[[row.id,true]])
  assert.equal(restarted.get(1,row.id)?.status,"completed")
  assert.equal(restarted.list(2).length,1)
  await next.stop()
})

test("crashed reservation recovers after expiry",async t => {
  const { store,dir } = await fixture(t)
  const now = Date.now()+60000
  const r = await store.create(3,{task:"test",remindAt:now})
  await store.claim(now)
  const restart = new Store(dir)
  await restart.init()
  assert.equal(await restart.claim(now+10000),undefined)
  assert.equal((await restart.claim(now+120000))?.id,r.id)
})

test("Telegraf messages, buttons, private chats and user isolation with a fake API",async t => {
  const { store } = await fixture(t)
  type Payload = { text?:string,chat_id?:number,reply_markup?:{inline_keyboard:{callback_data:string}[][]} }
  const messages: Payload[] = []
  t.mock.method(Telegram.prototype,"callApi",async (_method:string,payload:Payload) => {
    if (payload.text) messages.push(payload)
    return true
  })
  const bot = new Telegraf("offline")
  const me = {id:99,is_bot:true as const,first_name:"Bot",username:"RemindMeAPBot",
    can_join_groups:false,can_read_all_group_messages:false,supports_inline_queries:false}
  bot.botInfo = me
  const close = register(bot,store)
  t.after(close)
  let n=0
  async function send(id:number,text:string,callback=false,group=false) {
    const from = {id,is_bot:false as const,first_name:"Test"}
    const chat = group ? {id:-10,type:"group" as const,title:"Group"} :
      {id,type:"private" as const,first_name:"Test"}
    const message = {message_id:++n,date:1,chat,from,text}
    if (callback) await bot.handleUpdate({update_id:n,callback_query:{
      id:String(n),from,chat_instance:"local",message:{...message,from:me},data:text
    }})
    else await bot.handleUpdate({update_id:n,message})
    return messages.at(-1)!
  }
  const firstButton = (m:Payload) => m.reply_markup!.inline_keyboard[0][0].callback_data
  assert.equal(commands.length,9)
  await send(1,"/remind 5m hidden",false,true)
  assert.equal(messages.length,0)
  assert.match((await send(1,"/start")).text!,/Test/)
  await send(1,"/remind 5m water")
  const r = store.list(1)[0]
  await send(2,"/remind 2h lecture")
  assert.doesNotMatch((await send(2,"/list")).text!,/water/)
  for (const cmd of ["/delete "+r.id,"/edit "+r.id+" 5m test"]) {
    assert.doesNotMatch((await send(2,cmd)).text!,/water/)
  }
  for (const cmd of ["edit","delete","done","s5","s15","s30"]) {
    assert.doesNotMatch((await send(2,cmd+":"+r.id+":0",true)).text!,/water/)
  }
  assert.equal(store.list(1)[0].revision,0)
  await send(1,"edit:"+r.id+":0",true)
  await send(1,"2h changed")
  assert.equal(store.list(1)[0].task,"changed")
  await send(1,"/timezone UTC")
  assert.equal(store.zone(1),"UTC")
  await new Scheduler(store,(job,late)=>notify(bot,store,job,late),()=>r.remindAt+8e6).tick()
  const notification = messages.find(m=>m.chat_id===1 && m.text?.startsWith("Delayed"))!
  assert.match(notification.text!,/changed/)
  for (const m of [5,15,30]) {
    const version = store.get(1,r.id)!.revision
    await send(1,"s"+m+":"+r.id+":"+version,true)
    assert.ok(Math.abs(store.list(1)[0].remindAt-Date.now()-m*60000)<3000)
  }
  const confirm = firstButton(await send(1,"/delete "+r.id))
  await send(2,confirm,true)
  assert.equal(store.list(1).length,1)
  await send(1,"cancel",true)
  await send(1,confirm,true)
  assert.equal(store.list(1).length,1)
  await send(1,firstButton(await send(1,"/delete "+r.id)),true)
  assert.equal(store.get(1,r.id),undefined)
  await send(1,"5m new")
  const pending = store.list(1)[0]
  await send(1,"done:"+pending.id+":0",true)
  assert.equal(store.get(1,pending.id)?.status,"done")
  const clear = firstButton(await send(1,"/clear"))
  await send(2,clear,true)
  assert.ok(store.snapshot(2))
  await send(1,clear,true)
  assert.equal(store.snapshot(1),"")
  assert.ok(store.snapshot(2))
})
