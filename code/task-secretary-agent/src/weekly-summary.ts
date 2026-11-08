import { nameOf, routingVerdict, type DecisionRecord } from "./decision-journal.js";
import { escapeTelegramHtml } from "./telegram-cards.js";
import type { TelegramPerson } from "./team.js";

const ERROR_LIMIT = 5;

const picked = (record: DecisionRecord): number => record.routing?.picked ?? record.by;

const percent = (part: number, total: number): string =>
  `${Math.round((100 * part) / total)}%`;

export function weeklySummary(
  records: readonly DecisionRecord[],
  people: readonly TelegramPerson[],
  period: { from: string; to: string },
  timeZone: string,
): string | null {
  const routed = records.filter(record => record.routing !== null);
  if (routed.length === 0) return null;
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
  const errors = judged
    .filter(({ verdict }) => verdict === "wrong")
    .slice(-ERROR_LIMIT)
    .map(({ record }) => {
      const outcome =
        record.decision === "forward" && record.forwardedTo !== null
          ? `переслано: ${name(record.forwardedTo)}`
          : "«не моё»";
      return `• «${escapeTelegramHtml(record.title)}» — бот выбрал: ${name(picked(record))}, ${outcome}`;
    });
  return [
    `<b>Разбор задач за неделю</b> (${day.format(new Date(period.from))} – ${day.format(new Date(period.to))})`,
    `Задач с выбором человека: ${picks.size}, из них «не уверен»: ${unsure} (${percent(unsure, picks.size)}).`,
    judged.length === 0
      ? "Ответов на карточки с выбранным человеком пока нет."
      : `Бот угадал человека: ${right} из ${judged.length} (${percent(right, judged.length)}).`,
    ...[...byPerson].map(
      ([telegramUserId, score]) => `• ${name(telegramUserId)} — ${score.right} из ${score.total}`,
    ),
    ...(errors.length > 0 ? ["", "Ошибки:", ...errors] : []),
  ].join("\n");
}
