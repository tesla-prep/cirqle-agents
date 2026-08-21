import { z } from "zod";

import type { CommunicationChannel } from "./contracts.js";

const guidelineRuleSchema = z
  .object({
    ruleId: z.string().trim().min(1).max(200),
    instruction: z.string().trim().min(1).max(2_000),
    prohibitedPhrases: z
      .array(z.string().trim().min(1).max(200))
      .max(100),
  })
  .strict();

const channelRuleSchema = z
  .object({
    maxCharacters: z.number().int().positive().max(20_000),
    maxLines: z.number().int().positive().max(200),
    emojiPolicy: z.enum(["none", "light", "only_if_customer_used"]),
    requiresGreeting: z.boolean(),
    requiresSignoff: z.boolean(),
  })
  .strict();

export const communicationGuidelinesSnapshotSchema = z
  .object({
    resourceId: z.string().uuid(),
    resourceVersion: z.string().trim().min(1).max(200),
    loadedAt: z.iso.datetime({ offset: true }),
    instructionsMarkdown: z.string().trim().min(1).max(50_000),
    defaultLanguage: z.string().trim().min(2).max(20),
    brandVoiceRules: z.array(guidelineRuleSchema).min(1).max(100),
    prohibitedBehaviours: z.array(guidelineRuleSchema).min(1).max(100),
    channelRules: z
      .object({
        instagram: channelRuleSchema,
        messenger: channelRuleSchema,
        whatsapp: channelRuleSchema,
        sms: channelRuleSchema,
        email: channelRuleSchema,
        telegram: channelRuleSchema,
      })
      .strict(),
  })
  .strict();

export type CommunicationGuidelinesSnapshot = z.infer<
  typeof communicationGuidelinesSnapshotSchema
>;

export type PresentationValidationResult = {
  approved: boolean;
  resourceVersion: string;
  appliedRuleIds: readonly string[];
  violatedRuleIds: readonly string[];
};

function countEmoji(text: string): number {
  return [...text.matchAll(/\p{Extended_Pictographic}/gu)].length;
}

function hasGreeting(text: string): boolean {
  const candidate = text.trim();
  return (
    /^(hello|hi|dear)\b/i.test(candidate) ||
    /^(здравствуйте|здравствуй|добрый день|доброе утро|добрый вечер|привет)(?:[!,.\s]|$)/iu.test(
      candidate,
    )
  );
}

function hasSignoff(text: string): boolean {
  return (
    /(^|\n)(best|kind regards|regards|thanks|thank you)[,\s\n]/i.test(text) ||
    /(^|\n)\s*(с уважением|спасибо)(?:[!,.\s]|$)/iu.test(text)
  );
}

export function composeReceptionAcknowledgement(
  channel: CommunicationChannel,
): string {
  if (channel === "email") {
    return "Hello,\n\nHappy to help. I'm checking this for you.\n\nBest,\nCIRQLE";
  }
  return "Happy to help. I'm checking this for you.";
}

export function validateReplyPresentation(input: {
  candidate: string;
  channel: CommunicationChannel;
  customerUsedEmoji: boolean;
  expectedResourceId: string;
  evaluatedAt: string;
  maxSnapshotAgeMs: number;
  snapshot: CommunicationGuidelinesSnapshot;
  mode?: "reception" | "agent";
}): PresentationValidationResult {
  const violations = new Set<string>();
  const appliedRules = [
    ...input.snapshot.brandVoiceRules,
    ...input.snapshot.prohibitedBehaviours,
  ];
  if (input.snapshot.resourceId !== input.expectedResourceId) {
    violations.add("guidelines.resource_identity");
  }
  const age =
    new Date(input.evaluatedAt).getTime() -
    new Date(input.snapshot.loadedAt).getTime();
  if (age < -60_000 || age > input.maxSnapshotAgeMs) {
    violations.add("guidelines.current_version");
  }
  if (input.snapshot.defaultLanguage.toLowerCase() !== "en") {
    violations.add("guidelines.reception_language");
  }
  const rule = input.snapshot.channelRules[input.channel];
  if (input.candidate.length === 0 || input.candidate.length > rule.maxCharacters) {
    violations.add(`channel.${input.channel}.length`);
  }
  if (input.candidate.split("\n").length > rule.maxLines) {
    violations.add(`channel.${input.channel}.lines`);
  }
  const emojiCount = countEmoji(input.candidate);
  if (
    (rule.emojiPolicy === "none" && emojiCount > 0) ||
    (rule.emojiPolicy === "only_if_customer_used" &&
      !input.customerUsedEmoji &&
      emojiCount > 0) ||
    (rule.emojiPolicy === "light" && emojiCount > 2)
  ) {
    violations.add(`channel.${input.channel}.emoji`);
  }
  if (rule.requiresGreeting && !hasGreeting(input.candidate)) {
    violations.add(`channel.${input.channel}.greeting`);
  }
  if (rule.requiresSignoff && !hasSignoff(input.candidate)) {
    violations.add(`channel.${input.channel}.signoff`);
  }
  const normalizedCandidate = input.candidate.toLocaleLowerCase();
  for (const globalRule of appliedRules) {
    if (
      globalRule.prohibitedPhrases.some(phrase =>
        normalizedCandidate.includes(phrase.toLocaleLowerCase()),
      )
    ) {
      violations.add(globalRule.ruleId);
    }
  }
  if (input.mode !== "agent") {
    if (/\b(ai|bot|automated|automation)\b/i.test(input.candidate)) {
      violations.add("reception.no_automation_disclosure");
    }
    if (/\b(sales|support|department|team)\b/i.test(input.candidate)) {
      violations.add("reception.no_destination_disclosure");
    }
    if (/\b(within|in the next|soon|right away|immediately)\b/i.test(input.candidate)) {
      violations.add("reception.no_response_time_promise");
    }
  }
  return {
    approved: violations.size === 0,
    resourceVersion: input.snapshot.resourceVersion,
    appliedRuleIds: appliedRules.map(ruleEntry => ruleEntry.ruleId),
    violatedRuleIds: [...violations],
  };
}

export function validateAgentReplyPresentation(
  input: Omit<Parameters<typeof validateReplyPresentation>[0], "mode">,
): PresentationValidationResult {
  return validateReplyPresentation({ ...input, mode: "agent" });
}
