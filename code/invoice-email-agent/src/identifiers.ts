import { createHash } from "node:crypto";

export function stableIdentifier(prefix: string, ...parts: string[]): string {
  const digest = createHash("sha256").update(parts.join("\u0000")).digest("hex");
  return `${prefix}_${digest.slice(0, 48)}`;
}

export function sha256(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

export function financeReplyBindingId(chatId: number, messageId: string): string {
  return stableIdentifier("finance_message", String(chatId), messageId);
}
