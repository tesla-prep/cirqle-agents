import { z } from "zod";

import {
  crmProposalSchema,
  type CrmProposalOperation,
} from "./proposals.js";

const objectTypeSchema = z.enum(["contact", "company", "deal", "ticket"]);

const approvedProposalAuthorizationSchema = z
  .object({
    kind: z.literal("approved_proposal"),
    authorizationId: z.string().trim().min(1).max(500),
    decisionId: z.string().trim().min(1).max(1_000),
    reviewerId: z.string().trim().min(1).max(500),
    decidedAt: z.iso.datetime({ offset: true }),
    proposal: crmProposalSchema,
  })
  .strict();

export type ApprovedProposalAuthorization = z.infer<
  typeof approvedProposalAuthorizationSchema
>;

export interface HubSpotMutationReceipt {
  recordId: string;
  activityId?: string;
  taskId?: string;
}

export interface HubSpotMutationPort {
  readProperties(input: {
    objectType: z.infer<typeof objectTypeSchema>;
    recordId: string;
    propertyNames: string[];
  }): Promise<Record<string, string | null>>;
  readTaskProperties(input: {
    taskId: string;
    propertyNames: string[];
  }): Promise<Record<string, string | null>>;
  findExistingForCreate(input: {
    objectType: z.infer<typeof objectTypeSchema>;
    properties: Record<string, string>;
  }): Promise<string[]>;
  mutate(input: {
    objectType: z.infer<typeof objectTypeSchema>;
    targetRecordId: string | null;
    operation: CrmProposalOperation;
  }): Promise<HubSpotMutationReceipt>;
}

export class HubSpotMutationPortError extends Error {
  constructor(readonly outcome: "failed" | "unknown") {
    super(`HubSpot mutation ${outcome}.`);
    this.name = "HubSpotMutationPortError";
  }
}

export type CrmMutationOutcome =
  | {
      authorizationId: string;
      status: "applied";
      oldValues: Record<string, string | null>;
      receipt: HubSpotMutationReceipt;
      completedAt: string;
    }
  | {
      authorizationId: string;
      status: "stale";
      oldValues: Record<string, string | null>;
      completedAt: string;
    }
  | {
      authorizationId: string;
      status: "failed" | "unknown";
      oldValues: Record<string, string | null>;
      completedAt: string;
    };

function resolveMutation(authorization: ApprovedProposalAuthorization): {
  objectType: z.infer<typeof objectTypeSchema>;
  targetRecordId: string | null;
  operation: CrmProposalOperation;
} {
  const proposal = authorization.proposal;
  if (proposal.reviewStatus !== "pending") {
    throw new Error("A blocked proposal cannot authorize a CRM mutation.");
  }
  const targetRecordId =
    proposal.match.status === "matched"
      ? proposal.match.candidates[0]?.recordId ?? null
      : null;
  if (
    proposal.operation.kind === "create_record" &&
    proposal.match.status !== "create"
  ) {
    throw new Error("Record creation authorization has an invalid match state.");
  }
  if (
    proposal.operation.kind !== "create_record" &&
    proposal.match.status !== "matched"
  ) {
    throw new Error("Scheduled mutation authorization requires a unique target.");
  }
  return {
    objectType: proposal.match.objectType,
    targetRecordId,
    operation: proposal.operation,
  };
}

export class CrmMutationGateway {
  constructor(private readonly hubSpot: HubSpotMutationPort) {}

  async apply(
    rawAuthorization: ApprovedProposalAuthorization,
    completedAt = new Date().toISOString(),
  ): Promise<CrmMutationOutcome> {
    const authorization =
      approvedProposalAuthorizationSchema.parse(rawAuthorization);
    const mutation = resolveMutation(authorization);
    let oldValues: Record<string, string | null> = {};

    try {
      if (mutation.operation.kind === "create_record") {
        const existing = await this.hubSpot.findExistingForCreate({
          objectType: mutation.objectType,
          properties: mutation.operation.properties,
        });
        if (existing.length > 0) {
          return {
            authorizationId: authorization.authorizationId,
            status: "stale",
            oldValues,
            completedAt,
          };
        }
      } else {
        if (!mutation.targetRecordId) {
          throw new Error("A target record is required for this CRM mutation.");
        }
        const propertyNames =
          mutation.operation.kind === "set_property"
            ? [mutation.operation.propertyName]
            : [];
        oldValues = await this.hubSpot.readProperties({
          objectType: mutation.objectType,
          recordId: mutation.targetRecordId,
          propertyNames,
        });
        if (
          mutation.operation.kind === "upsert_task" &&
          mutation.operation.taskId !== null
        ) {
          const taskValues = await this.hubSpot.readTaskProperties({
            taskId: mutation.operation.taskId,
            propertyNames: Object.keys(mutation.operation.currentValues),
          });
          oldValues = {
            ...oldValues,
            ...Object.fromEntries(
              Object.entries(taskValues).map(([key, value]) => [
                `task.${key}`,
                value,
              ]),
            ),
          };
          if (
            Object.entries(mutation.operation.currentValues).some(
              ([key, expected]) => taskValues[key] !== expected,
            )
          ) {
            return {
              authorizationId: authorization.authorizationId,
              status: "stale",
              oldValues,
              completedAt,
            };
          }
        }
        if (
          mutation.operation.kind === "set_property" &&
          oldValues[mutation.operation.propertyName] !==
            mutation.operation.currentValue
        ) {
          return {
            authorizationId: authorization.authorizationId,
            status: "stale",
            oldValues,
            completedAt,
          };
        }
      }

      const receipt = await this.hubSpot.mutate({
        objectType: mutation.objectType,
        targetRecordId: mutation.targetRecordId,
        operation: mutation.operation,
      });
      return {
        authorizationId: authorization.authorizationId,
        status: "applied",
        oldValues,
        receipt,
        completedAt,
      };
    } catch (error) {
      const status =
        error instanceof HubSpotMutationPortError ? error.outcome : "failed";
      return {
        authorizationId: authorization.authorizationId,
        status,
        oldValues,
        completedAt,
      };
    }
  }
}
