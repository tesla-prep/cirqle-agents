import { z } from "zod";

import type { AgentContentSnapshot } from "./contracts.js";

const salesConfigurationSchema = z
  .object({
    qualificationFields: z.array(z.string().trim().min(1)).min(1),
    requiredQualificationFields: z.array(z.string().trim().min(1)),
    conversionGoals: z
      .array(z.object({ id: z.string().trim().min(1) }).loose())
      .default([]),
    recoveryPolicy: z
      .object({
        chatDelayMinutes: z.number().int().positive(),
        emailDelayMinutes: z.number().int().positive(),
        maximumNudges: z.literal(1),
      })
      .loose(),
  })
  .loose()
  .refine(value =>
    value.requiredQualificationFields.every(field =>
      value.qualificationFields.includes(field),
    ),
  );

const questionFunnelConfigurationSchema = z
  .object({
    handoffTopics: z.array(
      z.object({ triggers: z.array(z.string()).default([]) }).loose(),
    ),
  })
  .loose();

const salesMarkdownConfigurationSchema = z
  .object({
    text: z.string().trim().min(1),
    compiled: salesConfigurationSchema,
  })
  .loose();

const supportMarkdownConfigurationSchema = z
  .object({
    text: z.string().trim().min(1),
    compiled: z
      .object({
        diagnosticQuestions: z.array(z.string().trim().min(1)).min(1),
        handoffTriggers: z.array(z.string().trim().min(1)).min(1),
      })
      .loose(),
  })
  .loose();

export type SalesConfiguration = {
  qualificationFields: string[];
  requiredQualificationFields: string[];
  conversionGoalIds: string[];
  recoveryPolicy: { chatDelayMinutes: number; emailDelayMinutes: number };
};

export type SupportConfiguration = {
  handoffTriggers: readonly string[];
};

function slotPayload(
  snapshot: AgentContentSnapshot,
  slot: string,
): unknown {
  return snapshot.versions.find(version => version.slot === slot)?.payload;
}

export function readSalesConfiguration(
  snapshot: AgentContentSnapshot,
): SalesConfiguration | null {
  const payload = slotPayload(snapshot, "sales_configuration");
  const markdown = salesMarkdownConfigurationSchema.safeParse(payload);
  const parsed = salesConfigurationSchema.safeParse(
    markdown.success ? markdown.data.compiled : payload,
  );
  if (!parsed.success) return null;
  return {
    qualificationFields: parsed.data.qualificationFields,
    requiredQualificationFields: parsed.data.requiredQualificationFields,
    conversionGoalIds: parsed.data.conversionGoals.map(goal => goal.id),
    recoveryPolicy: {
      chatDelayMinutes: parsed.data.recoveryPolicy.chatDelayMinutes,
      emailDelayMinutes: parsed.data.recoveryPolicy.emailDelayMinutes,
    },
  };
}

export function readSupportConfiguration(
  snapshot: AgentContentSnapshot,
): SupportConfiguration | null {
  const payload = slotPayload(snapshot, "question_funnel_configuration");
  const markdown = supportMarkdownConfigurationSchema.safeParse(payload);
  const legacy = questionFunnelConfigurationSchema.safeParse(payload);
  const configured = markdown.success
    ? markdown.data.compiled.handoffTriggers
    : legacy.success
      ? legacy.data.handoffTopics.flatMap(topic => topic.triggers)
      : null;
  if (configured == null) return null;
  const handoffTriggers = configured
    .map(trigger => trigger.trim().toLocaleLowerCase())
    .filter(trigger => trigger.length > 0);
  return handoffTriggers.length > 0 ? { handoffTriggers } : null;
}
