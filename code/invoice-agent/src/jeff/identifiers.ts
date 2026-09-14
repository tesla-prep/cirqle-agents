import { createHash } from "node:crypto";

export function stableKey(prefix: string, ...parts: string[]): string {
  const digest = createHash("sha256").update(parts.join("\u0000")).digest("hex");
  return `${prefix}_${digest.slice(0, 48)}`;
}

export function actorId(submissionId: string): string {
  return stableKey("jeff", submissionId);
}

export function commandFingerprint(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}
