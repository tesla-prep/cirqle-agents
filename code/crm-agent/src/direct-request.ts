import { z } from "zod";

import {
  crmProposalOperationSchema,
  type CrmProposalOperation,
} from "./proposal-operations.js";
import type { AuthorizedDirectRequestEnvelope } from "./mutation-gateway.js";

const objectTypeSchema = z.enum(["contact", "company", "deal", "ticket"]);
const matchCandidateSchema = z
  .object({
    recordId: z.string().trim().min(1).max(200),
    matchedBy: z.enum([
      "verified_identifier",
      "email",
      "phone",
      "approved_association",
    ]),
    matchedValue: z.string().trim().min(1).max(500),
  })
  .strict();

export const directRequestInterpretationSchema = z
  .object({
    intent: z.enum(["mutation", "clarification", "not_mutation"]),
    objectType: objectTypeSchema.nullable(),
    targetRecordId: z.string().trim().min(1).max(200).nullable(),
    matchCandidates: z.array(matchCandidateSchema).max(20),
    operation: crmProposalOperationSchema.nullable(),
    statedOperation: z.string().trim().min(1).max(500).nullable(),
    statedValues: z.array(z.string().max(10_000)).max(100),
    authorizationBasis: z.string().trim().min(1).max(2_000).nullable(),
    clarificationQuestion: z.string().trim().min(1).max(2_000).nullable(),
  })
  .strict()
  .superRefine((value, context) => {
    if (value.intent === "mutation") {
      if (
        !value.objectType ||
        !value.operation ||
        !value.statedOperation ||
        !value.authorizationBasis
      ) {
        context.addIssue({
          code: "custom",
          message: "A mutation requires an exact operation and authorization basis.",
        });
        return;
      }
      if (value.operation.kind === "create_record") {
        if (value.targetRecordId !== null || value.matchCandidates.length > 0) {
          context.addIssue({
            code: "custom",
            path: ["targetRecordId"],
            message: "A create request cannot retain a target match.",
          });
        }
      } else if (
        value.targetRecordId === null ||
        value.matchCandidates.length !== 1 ||
        value.matchCandidates[0]?.recordId !== value.targetRecordId
      ) {
        context.addIssue({
          code: "custom",
          path: ["matchCandidates"],
          message: "A mutation requires exactly one verified target match.",
        });
      }
    }
    if (
      value.intent === "clarification" &&
      value.clarificationQuestion === null
    ) {
      context.addIssue({
        code: "custom",
        path: ["clarificationQuestion"],
        message: "A clarification intent requires one question.",
      });
    }
  });

export type DirectRequestInterpretation = z.infer<
  typeof directRequestInterpretationSchema
>;
export type ResolvedDirectRequest = DirectRequestInterpretation & {
  intent: "mutation";
  objectType: z.infer<typeof objectTypeSchema>;
  operation: CrmProposalOperation;
  statedOperation: string;
  authorizationBasis: string;
};

export interface DirectRequestInterpretationInput {
  channel: "telegram" | "mcp";
  requesterId: string;
  requestId: string;
  text: string;
  conversation: Array<{ role: "user" | "assistant"; text: string }>;
}

export const directRequestExecutionResultSchema = z.discriminatedUnion(
  "status",
  [
    z.object({ status: z.literal("not_direct") }).strict(),
    z
      .object({
        status: z.literal("clarification"),
        message: z.string().trim().min(1).max(2_000),
      })
      .strict(),
    z
      .object({
        status: z.enum(["applied", "stale", "failed", "unknown"]),
        authorizationId: z.string().min(1),
        recordId: z.string().min(1).nullable(),
        oldValues: z.record(z.string(), z.string().nullable()),
        completedAt: z.iso.datetime({ offset: true }),
      })
      .strict(),
  ],
);

export type DirectRequestExecutionResult = z.infer<
  typeof directRequestExecutionResultSchema
>;

function operationValues(operation: CrmProposalOperation): string[] {
  if (operation.kind === "set_property") {
    return [operation.proposedValue];
  }
  if (operation.kind === "attach_activity") {
    return [
      operation.activityType,
      operation.body,
      ...(operation.occurredAt ? [operation.occurredAt] : []),
    ];
  }
  if (operation.kind === "upsert_task") {
    return [
      operation.ownerId,
      operation.channel,
      operation.dueAt,
      operation.subject,
    ];
  }
  return Object.values(operation.properties);
}

export function requireDirectAuthorizationBinding(
  interpretation: DirectRequestInterpretation,
  input: DirectRequestInterpretationInput,
): ResolvedDirectRequest {
  if (
    interpretation.intent !== "mutation" ||
    !interpretation.operation ||
    !interpretation.objectType
  ) {
    throw new Error("Direct request is not a resolved mutation.");
  }
  if (!interpretation.statedOperation || !interpretation.authorizationBasis) {
    throw new Error("Direct request is missing human authorization evidence.");
  }
  const humanEvidence = [
    ...input.conversation
      .filter(turn => turn.role === "user")
      .map(turn => turn.text),
    input.text,
  ].join("\n");
  if (
    !humanEvidence.includes(interpretation.statedOperation) ||
    !humanEvidence.includes(interpretation.authorizationBasis) ||
    interpretation.statedValues.some(value => !humanEvidence.includes(value))
  ) {
    throw new Error("Direct request evidence is not present in human input.");
  }
  const stated = new Set(interpretation.statedValues);
  if (
    operationValues(interpretation.operation).some(value => !stated.has(value))
  ) {
    throw new Error("Direct request values are not bound to stated values.");
  }
  return interpretation as ResolvedDirectRequest;
}

export function createDirectAuthorizationEnvelope(
  input: DirectRequestInterpretationInput,
  request: ResolvedDirectRequest,
  authorizedAt: string,
): AuthorizedDirectRequestEnvelope {
  return {
    kind: "direct_request",
    authorizationId: `${input.channel}:${input.requesterId}:${input.requestId}`,
    source: {
      channel: input.channel,
      requesterId: input.requesterId,
      requestId: input.requestId,
    },
    statedOperation: request.statedOperation,
    statedValues: request.statedValues,
    authorizationBasis: request.authorizationBasis,
    authorizedAt,
    objectType: request.objectType,
    targetRecordId: request.targetRecordId,
    operation: request.operation,
  };
}

export function directRequestPrompt(
  input: DirectRequestInterpretationInput,
): string {
  return JSON.stringify(input);
}
