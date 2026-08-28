/** Shared normalization for deterministic evidence and grounding checks. */
export function normalizeText(value: string): string {
  return value.toLocaleLowerCase().replace(/\s+/g, " ").trim();
}
