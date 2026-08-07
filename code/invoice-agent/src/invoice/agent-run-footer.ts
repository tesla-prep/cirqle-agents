const SECONDS_PER_MINUTE = 60;

// Working time excludes the stretches where the run sits idle waiting for the
// human, so a clarification answered a day later still reports the seconds the
// agent actually spent on the invoice.
function formatWorkedTime(workedMs: number): string {
  const totalSeconds = Math.max(0, Math.round(workedMs / 1_000));
  if (totalSeconds < SECONDS_PER_MINUTE) {
    return `${totalSeconds}s`;
  }
  const minutes = Math.floor(totalSeconds / SECONDS_PER_MINUTE);
  const seconds = totalSeconds % SECONDS_PER_MINUTE;
  return seconds === 0 ? `${minutes}m` : `${minutes}m ${seconds}s`;
}

export function appendAgentRunFooter(
  text: string,
  modelName: string,
  workedMs: number,
): string {
  return `${text}\n\n${modelName} · ${formatWorkedTime(workedMs)}`;
}
