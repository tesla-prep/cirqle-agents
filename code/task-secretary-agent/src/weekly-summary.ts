import {
  nameOf,
  routingVerdict,
  type DecisionRecord,
  type UnansweredCard,
} from "./decision-journal.js";
import { escapeTelegramHtml } from "./telegram-cards.js";
import type { TelegramPerson } from "./team.js";

const ERROR_LIMIT = 5;
const UNANSWERED_TITLE_LIMIT = 10;

const picked = (record: DecisionRecord): number => record.routing?.picked ?? record.by;

const percent = (part: number, total: number): string =>
  `${Math.round((100 * part) / total)}%`;

function errorLines(
  wrong: readonly DecisionRecord[],
  name: (telegramUserId: number) => string,
): string[] {
  return wrong.slice(-ERROR_LIMIT).map(record => {
    const outcome =
      record.decision === "forward" && record.forwardedTo !== null
        ? `переслано: ${name(record.forwardedTo)}`
        : "«не моё»";
    return `• «${escapeTelegramHtml(record.title)}» — бот выбрал: ${name(picked(record))}, ${outcome}`;
  });
}

function unansweredLines(
  unanswered: readonly UnansweredCard[],
  name: (telegramUserId: number) => string,
): string[] {
  const waiting = new Map<number, string[]>();
  for (const card of unanswered) {
    waiting.set(card.telegramUserId, [...(waiting.get(card.telegramUserId) ?? []), card.title]);
  }
  return [...waiting].map(([telegramUserId, titles]) => {
    const shown = titles.slice(0, UNANSWERED_TITLE_LIMIT).map(title => `«${escapeTelegramHtml(title)}»`);
    const more = titles.length > shown.length ? ` и ещё ${titles.length - shown.length}` : "";
    return `• ${name(telegramUserId)} — ${titles.length}: ${shown.join(", ")}${more}`;
  });
}

export function weeklySummary(
  records: readonly DecisionRecord[],
  people: readonly TelegramPerson[],
  period: { from: string; to: string },
  timeZone: string,
  unanswered: readonly UnansweredCard[],
): string | null {
  const routed = records.filter(record => record.routing !== null);
  if (routed.length === 0 && unanswered.length === 0) return null;
  const name = (telegramUserId: number): string => escapeTelegramHtml(nameOf(people)(telegramUserId));
  const day = new Intl.DateTimeFormat("ru-RU", { timeZone, day: "numeric", month: "long" });
  const picks = new Map(routed.map(record => [record.proposalKey, record.routing?.picked ?? null]));
  const unsure = [...picks.values()].filter(picked => picked === null).length;
  const judged = routed.flatMap(record => {
    const verdict = routingVerdict(record);
    return verdict === null ? [] : [{ record, verdict }];
  });
  const right = judged.filter(({ verdict }) => verdict === "right").length;
  const byPerson = new Map<number, { right: number; total: number }>();
  for (const { record, verdict } of judged) {
    const score = byPerson.get(picked(record)) ?? { right: 0, total: 0 };
    score.total += 1;
    if (verdict === "right") score.right += 1;
    byPerson.set(picked(record), score);
  }
  const errors = errorLines(
    judged.filter(({ verdict }) => verdict === "wrong").map(({ record }) => record),
    name,
  );
  const waitingLines = unansweredLines(unanswered, name);
  return [
    `<b>Разбор задач за неделю</b> (${day.format(new Date(period.from))} – ${day.format(new Date(period.to))})`,
    ...(routed.length === 0
      ? []
      : [
          `Задач с выбором человека: ${picks.size}, из них «не уверен»: ${unsure} (${percent(unsure, picks.size)}).`,
          judged.length === 0
            ? "Ответов на карточки с выбранным человеком пока нет."
            : `Бот угадал человека: ${right} из ${judged.length} (${percent(right, judged.length)}).`,
          ...[...byPerson].map(
            ([telegramUserId, score]) => `• ${name(telegramUserId)} — ${score.right} из ${score.total}`,
          ),
        ]),
    ...(errors.length > 0 ? ["", "Ошибки:", ...errors] : []),
    ...(waitingLines.length > 0 ? ["", `Без ответа больше суток: ${unanswered.length}`, ...waitingLines] : []),
  ].join("\n");
}
