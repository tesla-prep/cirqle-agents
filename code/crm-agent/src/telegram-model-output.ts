export type TelegramModelOutput =
  | { kind: "clarification"; question: string }
  | { kind: "conversation"; message: string };

export function parseTelegramModelOutput(
  finalOutput: string,
): TelegramModelOutput | undefined {
  const value = finalOutput.trim();
  if (value.length === 0 || value.length > 1_000) return undefined;
  if (value.startsWith("CLARIFY: ") && value.endsWith("?")) {
    const question = value.slice("CLARIFY: ".length).trim();
    return question ? { kind: "clarification", question } : undefined;
  }
  if (value.startsWith("CHAT: ")) {
    const message = value.slice("CHAT: ".length).trim();
    return message ? { kind: "conversation", message } : undefined;
  }
  return undefined;
}
