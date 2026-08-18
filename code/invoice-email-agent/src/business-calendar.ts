function localDateKey(at: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(at);
  const value = (type: string): string => parts.find(part => part.type === type)?.value ?? "";
  return `${value("year")}-${value("month")}-${value("day")}`;
}

function localWeekday(at: Date, timeZone: string): string {
  return new Intl.DateTimeFormat("en-US", {
    timeZone,
    weekday: "short",
  }).format(at);
}

function localMinuteOfDay(at: Date, timeZone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(at);
  const value = (type: string): number => Number(
    parts.find(part => part.type === type)?.value ?? "0",
  );
  return value("hour") * 60 + value("minute");
}

export function businessDayDelay(input: {
  nowMs: number;
  businessDays: number;
  timeZone: string;
  holidays: readonly string[];
}): number {
  if (!Number.isInteger(input.businessDays) || input.businessDays < 1) {
    throw new Error("Business-day delay must be a positive integer.");
  }
  const holidays = new Set(input.holidays);
  let remaining = input.businessDays;
  let cursor = input.nowMs;
  let previousDate = localDateKey(new Date(cursor), input.timeZone);
  let targetDate: string | undefined;
  const targetMinute = localMinuteOfDay(new Date(cursor), input.timeZone);
  while (targetDate === undefined || localDateKey(new Date(cursor), input.timeZone) === targetDate) {
    cursor += 60 * 60 * 1_000;
    const at = new Date(cursor);
    const date = localDateKey(at, input.timeZone);
    if (date !== previousDate) {
      previousDate = date;
      const weekday = localWeekday(at, input.timeZone);
      if (weekday !== "Sat" && weekday !== "Sun" && !holidays.has(date)) {
        remaining -= 1;
        if (remaining === 0) targetDate = date;
      }
    }
    if (
      targetDate === date
      && localMinuteOfDay(at, input.timeZone) >= targetMinute
    ) {
      return Math.max(1_000, cursor - input.nowMs);
    }
  }
  return Math.max(1_000, cursor - input.nowMs);
}
