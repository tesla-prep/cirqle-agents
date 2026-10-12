import type { BridgeName } from "../matrix-ids.js";

/** What a staff member asked for in an account's «➕ Новый чат» room. */
export type NewChatCommand =
  | { kind: "chat"; person: string }
  | { kind: "group"; name: string; people: string[] }
  | { kind: "help"; problem?: string };

/**
 * "+1 (469) 555-12-34" → "+14695551234"; "@anna", "anna", "t.me/anna" → "@anna" on Telegram.
 * Undefined for anything else.
 */
export function personIdentifier(text: string, bridge: BridgeName): string | undefined {
  const value = text.trim();
  const digits = value.replace(/[\s().-]/g, "");
  if (/^\+?\d{7,15}$/.test(digits)) return `+${digits.replace(/^\+/, "")}`;
  if (bridge !== "telegram") return undefined;
  const username = value.match(/^(?:https?:\/\/)?(?:t\.me\/|@)?([A-Za-z][A-Za-z0-9_]{3,31})$/)?.[1];
  return username ? `@${username}` : undefined;
}

/**
 *   +14695551234                        → private chat with that number
 *   @anna (Telegram)                    → private chat with that username
 *   группа Parents 7B: +1469…, @anna    → new group with these people
 *
 * The name runs to the last colon before the people, so "группа 7B: parents: @anna"
 * names the group "7B: parents"; the colon of a t.me link never ends the name.
 */
export function parseNewChatCommand(text: string, bridge: BridgeName): NewChatCommand {
  const group = text.trim().match(/^(?:группа|group)\s+(.+):(?!\/\/)(.+)$/is);
  if (group?.[1] && group[2]) {
    const name = group[1].trim();
    const entries = group[2].split(/[,;\n]+/).map(entry => entry.trim()).filter(Boolean);
    const people = entries.map(entry => personIdentifier(entry, bridge));
    const unknown = entries.filter((_, index) => !people[index]);
    if (unknown.length) return { kind: "help", problem: `Не понял, кто это: ${unknown.join(", ")}.` };
    if (!people.length) return { kind: "help", problem: "В группе должен быть хотя бы один человек." };
    return { kind: "group", name, people: people as string[] };
  }
  const person = personIdentifier(text, bridge);
  return person ? { kind: "chat", person } : { kind: "help" };
}

/** The room's topic and the answer to anything it does not understand. */
export function newChatHelp(bridge: BridgeName): string {
  const telegram = bridge === "telegram";
  return [
    "Напишите сюда, с кем начать переписку от имени этого номера:",
    "• номер телефона, например +14695551234",
    ...(telegram ? ["• или username, например @anna"] : []),
    `• новая группа: группа Название: +14695551234, ${telegram ? "@anna" : "+12145550000"}`,
    "Чат откроется в этом пространстве, ссылка придёт сюда.",
    "Добавить или удалить участника группы: «Пригласить» и «Удалить из чата» в самой группе.",
  ].join("\n");
}
