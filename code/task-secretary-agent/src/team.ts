export interface TelegramPerson {
  telegramUserId: number;
  name: string;
  username: string | null;
}

export interface TeamPerson extends TelegramPerson {
  status: "requested" | "member" | "denied";
}

export type JoinRequestResult =
  | { kind: "requested" | "waiting" | "member" | "denied" }
  | { kind: "failed" };

export type JoinDecisionResult =
  | { kind: "added" | "declined"; person: TelegramPerson }
  | { kind: "missing" };

export function teamMembers(team: readonly TeamPerson[]): TelegramPerson[] {
  return team
    .filter(person => person.status === "member")
    .map(({ telegramUserId, name, username }) => ({ telegramUserId, name, username }));
}

export function personLabel(person: TelegramPerson): string {
  return person.username ? `${person.name} (@${person.username})` : person.name;
}

export function telegramPerson(user: {
  id: number;
  first_name: string;
  last_name?: string | undefined;
  username?: string | undefined;
}): TelegramPerson {
  return {
    telegramUserId: user.id,
    name: [user.first_name, user.last_name].filter(Boolean).join(" "),
    username: user.username ?? null,
  };
}
