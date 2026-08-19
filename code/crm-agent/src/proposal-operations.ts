import { z } from "zod";

const boundedText = z.string().trim().min(1).max(10_000);
export const crmPropertyNameSchema = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9_]+$/)
  .max(200);

const setPropertyOperationSchema = z
  .object({
    kind: z.literal("set_property"),
    propertyName: crmPropertyNameSchema,
    currentValue: z.string().max(10_000).nullable(),
    proposedValue: z.string().max(10_000),
  })
  .strict();

const attachActivityOperationSchema = z
  .object({
    kind: z.literal("attach_activity"),
    activityType: z.enum(["call", "email", "meeting", "note"]),
    body: boundedText,
    occurredAt: z.iso.datetime({ offset: true }).nullable(),
  })
  .strict();

const upsertTaskOperationSchema = z
  .object({
    kind: z.literal("upsert_task"),
    taskId: z.string().trim().min(1).max(200).nullable(),
    currentValues: z.record(
      z.string().trim().min(1).max(200),
      z.string().nullable(),
    ),
    ownerId: z.string().trim().min(1).max(200),
    channel: z.string().trim().min(1).max(200),
    dueAt: z.iso.datetime({ offset: true }),
    subject: boundedText,
    status: z.enum([
      "NOT_STARTED",
      "IN_PROGRESS",
      "COMPLETED",
      "WAITING",
      "DEFERRED",
    ]),
  })
  .strict();

const createRecordOperationSchema = z
  .object({
    kind: z.literal("create_record"),
    properties: z.record(
      crmPropertyNameSchema,
      z.string().max(10_000),
    ),
  })
  .strict();

export const crmProposalOperationSchema = z.discriminatedUnion("kind", [
  setPropertyOperationSchema,
  attachActivityOperationSchema,
  upsertTaskOperationSchema,
  createRecordOperationSchema,
]);

export type CrmProposalOperation = z.infer<typeof crmProposalOperationSchema>;
