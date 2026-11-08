import type { TaskRouting } from "./task-proposals.js";
import type { TelegramPerson } from "./team.js";

export type DecisionKind = "approve" | "reject" | "not_mine" | "forward" | "timeout";

export interface DecisionRecord {
  proposalKey: string;
  title: string;
  chatTitle: string;
  routing: TaskRouting | null;
  by: number;
  decision: DecisionKind;
  forwardedTo: number | null;
  at: string;
}

export interface RoutingExample {
  task: string;
  chat: string;
  botPicked: string;
  decidedBy: string;
  decision: DecisionKind;
  forwardedTo: string | null;
}

export const JOURNAL_LIMIT = 1_000;
const EXAMPLE_LIMIT = 30;

export function routingVerdict(record: DecisionRecord): "right" | "wrong" | null {
  const picked = record.routing?.picked;
  if (picked === null || picked === undefined || record.by !== picked) return null;
  if (record.decision === "approve" || record.decision === "reject") return "right";
  if (record.decision === "not_mine" || record.decision === "forward") return "wrong";
  return null;
}

export function nameOf(people: readonly TelegramPerson[]): (telegramUserId: number) => string {
  return telegramUserId =>
    people.find(person => person.telegramUserId === telegramUserId)?.name ??
    `id ${telegramUserId}`;
}

export function recentRoutingRecords(records: readonly DecisionRecord[]): DecisionRecord[] {
  return records
    .filter(record => record.routing !== null && record.decision !== "timeout")
    .slice(-EXAMPLE_LIMIT);
}

export function routingExamples(
  records: readonly DecisionRecord[],
  people: readonly TelegramPerson[],
): RoutingExample[] {
  const name = nameOf(people);
  return recentRoutingRecords(records).map(record => ({
      task: record.title,
      chat: record.chatTitle,
      botPicked:
        record.routing?.picked === null || record.routing?.picked === undefined
          ? "unsure"
          : name(record.routing.picked),
      decidedBy: name(record.by),
      decision: record.decision,
      forwardedTo: record.forwardedTo === null ? null : name(record.forwardedTo),
    }));
}
