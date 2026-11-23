import { z } from "zod";

const boundedText = z.string().trim().min(1).max(10_000);
const propertyName = z.string().trim().regex(/^[A-Za-z0-9_]+$/).max(200);

const conversationOutcomeShape = {
  schemaVersion: z.literal("1"),
  outcomeId: z.string().trim().min(1).max(200),
  producer: z.string().trim().min(1).max(200),
  customer: z
    .object({
      hubspotRecordId: z.string().trim().min(1).max(100).optional(),
      email: z.string().trim().min(1).max(320).optional(),
      phone: z.string().trim().min(1).max(100).optional(),
    })
    .strict(),
  properties: z.record(propertyName, boundedText),
  followUp: z
    .object({
      ownerId: z.string().trim().min(1).max(100),
      channel: z.string().trim().min(1).max(200),
      dueAt: z.iso.datetime({ offset: true }),
    })
    .strict()
    .optional(),
} as const;

// The MCP ingress parses bodies with express.json(), whose limit is 100 KB: a
// question and 20 turns of this size stay under it in two-byte (Cyrillic) text.
const conversationTurnSchema = z
  .object({
    role: z.enum(["user", "assistant"]),
    text: z.string().trim().min(1).max(1_500)
      .describe("Up to 1 500 characters; shorten a longer turn to what matters."),
  })
  .strict();

// The caller keeps the conversation and replays what matters, so one question
// is one durable run. `requestId` is what makes a retry a replay.
export const crmQuestionSchema = z
  .object({
    requestId: z.string().trim().min(1).max(200),
    question: boundedText,
    conversation: z.array(conversationTurnSchema).max(20).optional(),
  })
  .strict();

export const conversationOutcomeSchema = z
  .object(conversationOutcomeShape)
  .strict()
  .superRefine((value, context) => {
    if (Object.keys(value.properties).length > 50) {
      context.addIssue({
        code: "custom",
        path: ["properties"],
        message: "properties must contain at most 50 fields",
      });
    }
  });

export const crmResultSchema = z.discriminatedUnion("status", [
  z
    .object({
      schemaVersion: z.literal("1"),
      status: z.enum(["created", "updated"]),
      recordId: z.string().min(1),
      task: z
        .object({
          status: z.enum(["created", "updated"]),
          taskId: z.string().min(1),
        })
        .strict()
        .optional(),
    })
    .strict(),
  z
    .object({
      schemaVersion: z.literal("1"),
      status: z.literal("review_required"),
      reason: z.enum([
        "missing_identity",
        "missing_properties",
        "unsupported_property",
        "conflicting_identity",
        "record_not_found",
        "task_ambiguous",
        "authorization_required",
      ]),
    })
    .strict(),
]);

export type ConversationOutcome = z.infer<typeof conversationOutcomeSchema>;
export type CrmQuestion = z.infer<typeof crmQuestionSchema>;
export type CrmResult = z.infer<typeof crmResultSchema>;
