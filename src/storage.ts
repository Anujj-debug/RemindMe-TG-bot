export type Reminder = {
    id: string;
    chatId: number;
    task: string;
    remindAt: number;
};

import fs from "node:fs";

const FILE_PATH = "./data/reminders.json";

export function getReminders(): Reminder[] {
    const data = fs.readFileSync(FILE_PATH, "utf-8");

    return JSON.parse(data);
}

export function saveReminders(reminders: Reminder[]): void {
    fs.writeFileSync(
        FILE_PATH,
        JSON.stringify(reminders, null, 2)
    );
}