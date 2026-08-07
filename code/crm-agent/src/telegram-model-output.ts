export type TelegramModelOutput = { kind: "conversation"; message: string };

export function parseTelegramModelOutput(
  finalOutput: string,
): TelegramModelOutput | undefined {
  const value = finalOutput.trim();
  if (value.length === 0 || value.length > 1_000) return undefined;
  return { kind: "conversation", message: value };
}
