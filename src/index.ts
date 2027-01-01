import { Telegraf } from "telegraf";
import dotenv from "dotenv";

dotenv.config();

const token = process.env.BOT_TOKEN;

if (!token) {
    throw new Error("Bot token is missing");
}

const bot = new Telegraf(token);

bot.start((ctx) => {
    console.log(ctx.from);
    console.log(ctx.chat);
    console.log(ctx.message);

    ctx.reply(`Welcome to RemindMe, ${ctx.from.first_name}!`);
});

bot.command("help", (ctx) => {
    ctx.reply("Here are the available commands:\n/start\n/help\n/about");
});
bot.command("about", (ctx) => {
    ctx.reply("RemindMe is your personal Telegram reminder assistant.");
});

bot.on("text", (ctx) => {
    const message = ctx.message.text;

    ctx.reply(`You said: ${message}`);
});
bot.launch();

console.log("Bot is running...");