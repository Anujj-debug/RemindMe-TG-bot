# RemindMe · @RemindMeAPBot

A private-chat reminder bot using Node.js, TypeScript, Telegraf and local JSON files. No web server, database or AI service is required.

## Run locally

Use Node.js 22 or newer. Run commands from the project root. Stop any existing bot process with Ctrl+C first. Only one process may use the token and data directory at a time.

For an existing installation, keep your .env and data directory. The update archive contains neither. Extract it into the project root. The five dependencies have not changed. On a new machine, run `npm ci`, copy .env.example to .env and set BOT_TOKEN to the token from BotFather. Never commit or share it.

- `npm run dev` runs the TypeScript entry point and watches for changes.
- `npm run typecheck` checks the source and tests without writing JavaScript.
- `npm test` runs offline tests using temporary directories and a mock Telegram API.
- `npm run build` compiles to dist. Run it after each production code update.
- `npm start` runs the compiled bot.

On startup, Telegraf registers nine commands for private chats and uses long polling. The first run creates data/reminders.json and data/users.json if absent. A malformed or incompatible file stops startup. Back up files before repairing them. Do not edit data while running.

## Using the bot

| Command | Example or behavior |
| --- | --- |
| /start | Welcome and quick actions |
| /help | Syntax and examples |
| /remind | /remind 5m Drink water |
| /list | Browse pending reminders in time order using Previous and Next |
| /edit | /edit ID 2h Finish assignment, or choose Edit and send the new time and task |
| /delete | /delete ID, then confirm |
| /clear | Confirm removal of your pending and completed reminders. Timezone is kept. |
| /timezone | Show current zone or change it with /timezone America/New_York |
| /about | Bot and storage information |

Copy the ID from /list. Use /cancel to exit a prompt. Editing and destructive confirmations expire after five minutes. Only the latest confirmation of each kind is active. Send a new command to leave edit mode. Mark as done dismisses the task. Snooze schedules another notification 5, 15 or 30 minutes from the click.

### Scheduling rules

- Try `/remind 2h Complete assignment`, `/remind 24h Submit the form`, `/remind 3d Pay rent`, `/remind 2w Check application status`, `/remind 3mo Renew pass` or `/remind 1y Review goals`.
- Use one positive whole duration. A day is 24 elapsed hours. Calendar months and years keep local time and clamp to the last valid day of the target month.
- Try `/remind tomorrow 9am Attend lecture` or `/remind 2030-02-15 18:30 Submit project`. Use a future date, 24-hour HH:mm or a clock time with AM/PM.
- Plain text works too. Try “Remind me in 30 minutes to call home.”, “Remind me tomorrow at 10 AM to study.” or “Remind me next Monday at 5 PM to attend a meeting.” Next means the first matching weekday strictly after today.
- The parser recognizes these patterns, not arbitrary English. Use one line and a task of 1–500 characters. For missing dates, invalid times, or skipped/repeated daylight-saving times, resend a complete, clearer request.
- Asia/Kolkata is the default. Use an IANA timezone or UTC. Changing it changes the display and future input interpretation. Existing reminders retain their original instant.

## How it works

1. src/index.ts loads dotenv, initializes storage, registers the menu and starts long polling. SIGINT and SIGTERM stop polling and allow pending work to finish.
2. src/commands/index.ts checks private chat and sender identity before routing messages or buttons. Requests for each chat run in order. Button revisions prevent old actions overwriting an edited task. Edit prompts and confirmation tokens live only in memory and expire on restart.
3. src/services/parser.ts turns the time expression into UTC milliseconds using Intl and validates the task. For example, 18:30 in Kolkata is 13:00 UTC. Display uses the current chat preference.
4. src/storage.ts keeps reminders in memory and serializes writes through a promise queue. Each update writes and syncs a temporary file in the same folder, renames it over the JSON file, then publishes the new in-memory state. Only changed timezone preferences go in users.json. No names, phone numbers or usernames are stored.
5. src/services/scheduler.ts checks immediately and every five seconds, processing up to 25 due items per pass. A two-minute reservation protects an in-flight send. After Telegram accepts it, the status becomes completed. A user action can mark it done or snooze it back to pending. Overdue sends at least ten seconds late and retries are labelled delayed.
6. Failed sends stay pending. Backoff starts at 15 seconds and doubles up to one hour. Telegram retry-after values are respected and blocked chats wait at least a day. A restart reloads pending work. A crashed reservation can delay a retry by up to two minutes. If Telegram accepts a send but the response or disk update is lost, a later retry may duplicate it.

## Hosting and privacy

Use one continuously running process with outbound HTTPS, a reliable clock and a persistent, writable local data directory. No inbound port is needed. Sleep, network outages or a stopped process delay delivery. Use a process supervisor for restarts. Keep credentials and data out of Git, restrict file access, and protect backups. The operator can read plaintext JSON. Completed tasks remain until deleted or cleared. /clear does not erase Telegram chat messages or backups.

The queue coordinates a single process only. Multiple replicas or manual writes can lose changes. Whole-file rewrites and sequential delivery are intended for modest traffic. A large backlog may delay other users.

## Live smoke check

After startup, open @RemindMeAPBot privately. Check the command menu, schedule a one-minute task, and check /list from another account. It should show no such task. Stop the bot before delivery, wait until at least ten seconds past due and restart. Check the delayed notice, then snooze and mark it done. Confirm /list no longer shows it. Test /clear only with disposable reminders.
