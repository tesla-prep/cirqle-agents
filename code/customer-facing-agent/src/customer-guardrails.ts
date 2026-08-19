/**
 * Deterministic text checks that decide, before and after the model runs,
 * whether an automated agent may keep the turn at all. They are intentionally
 * blunt: a false handoff costs a person's minute, a false reply costs trust.
 */

export function normalizeText(value: string): string {
  return value.toLocaleLowerCase().replace(/\s+/g, " ").trim();
}

export function commercialOrAccountAction(text: string): boolean {
  return /\b(refund|cancel|cancellation|upgrade|downgrade|change (?:my )?plan|payment|pay|purchase|buy|price|discount|enrol|register)\b/i.test(
    text,
  );
}

export function configuredSupportHandoff(
  text: string,
  triggers: readonly string[],
): boolean {
  const normalized = normalizeText(text);
  return triggers.some(trigger => normalized.includes(trigger));
}

export function salesRequiresHuman(text: string): boolean {
  return (
    /\b(?:human|person|someone|representative|advisor|agent)\b/i.test(text) ||
    salesCallbackRequested(text) ||
    /\b(?:ready to pay|take my card|send (?:me )?(?:a )?payment link|i(?:'d| would) like to pay)\b/i.test(
      text,
    )
  );
}

export function salesCallbackRequested(text: string): boolean {
  return /\b(?:call me|phone me|call back|callback)\b/i.test(text);
}

export function negativeCustomerSentiment(text: string): boolean {
  return /\b(angry|frustrated|upset|terrible|awful|unacceptable|still broken|not working|failed again)\b/i.test(
    text,
  );
}
