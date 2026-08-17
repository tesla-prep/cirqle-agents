import { createHash } from "node:crypto";

import { z } from "zod";

import type {
  CrmReconciliationBatch,
  GBrainReconciliationDelta,
  JsonValue,
} from "./reconciliation.js";

const boundedText = z.string().trim().min(1).max(10_000);
const recordType = z.enum(["contact", "company", "deal", "ticket"]);
const matchedBy = z.enum([
  "verified_identifier",
  "email",
  "phone",
  "approved_association",
]);

const matchCandidateSchema = z
  .object({
    recordId: z.string().trim().min(1).max(200),
    matchedBy,
    matchedValue: z.string().trim().min(1).max(500),
  })
  .strict();

export const proposalMatchSchema = z
  .object({
    status: z.enum(["matched", "ambiguous", "incomplete", "create"]),
    objectType: recordType,
    candidates: z.array(matchCandidateSchema).max(20),
    missingInformation: z.array(z.string().trim().min(1).max(500)).max(20),
  })
  .strict();

const setPropertyOperationSchema = z
  .object({
    kind: z.literal("set_property"),
    propertyName: z.string().trim().regex(/^[A-Za-z0-9_]+$/).max(200),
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
      z.string().trim().regex(/^[A-Za-z0-9_]+$/).max(200),
      z.string().max(10_000),
    ),
  })
  .strict();

const crmProposalOperationSchema = z.discriminatedUnion("kind", [
  setPropertyOperationSchema,
  attachActivityOperationSchema,
  upsertTaskOperationSchema,
  createRecordOperationSchema,
]);

const proposalDraftSchema = z
  .object({
    match: proposalMatchSchema,
    operation: crmProposalOperationSchema,
    reason: boundedText,
    evidenceExcerpt: boundedText,
    sourceType: z.string().trim().min(1).max(200),
    matchingPattern: z.string().trim().min(1).max(200),
  })
  .strict();

export const proposalBuilderOutputSchema = z
  .object({
    proposals: z.array(proposalDraftSchema).max(20),
  })
  .strict();

type CrmProposalOperation = z.infer<typeof crmProposalOperationSchema>;
export type ProposalBuilderOutput = z.infer<typeof proposalBuilderOutputSchema>;
type ProposalDraft = z.infer<typeof proposalDraftSchema>;
type ProposalMatch = z.infer<typeof proposalMatchSchema>;

export interface ReviewPreference {
  decisionId: string;
  proposalKind: CrmProposalOperation["kind"];
  instruction: string;
  sourceType?: string;
  crmField?: string;
  matchingPattern?: string;
}

const proposalSourceEvidenceSchema = z
  .object({
    sourceId: z.string().min(1),
    slug: z.string().min(1),
    versionId: z.string().min(1),
    revisedAt: z.iso.datetime({ offset: true }),
    deltaId: z.string().min(1),
    contentFingerprint: z.string().min(1),
    excerpt: boundedText,
  })
  .strict();

export const crmProposalSchema = z
  .object({
    proposalId: z.string().min(1),
    lineageId: z.string().min(1),
    version: z.number().int().positive(),
    scheduled: z.literal(true),
    createdAt: z.iso.datetime({ offset: true }),
    match: proposalMatchSchema,
    operation: crmProposalOperationSchema,
    reason: boundedText,
    sourceType: z.string().min(1).max(200),
    matchingPattern: z.string().min(1).max(200),
    sourceEvidence: proposalSourceEvidenceSchema,
    reviewStatus: z.enum(["pending", "blocked"]),
    appliedReviewDecisionIds: z.array(z.string().min(1)),
    reviewConflicts: z.array(
      z
        .object({
          decisionIds: z.array(z.string().min(1)),
          instructions: z.array(z.string().min(1)),
        })
        .strict(),
    ),
  })
  .strict();

export type ProposalSourceEvidence = z.infer<
  typeof proposalSourceEvidenceSchema
>;
export type CrmProposal = z.infer<typeof crmProposalSchema>;

export interface CrmProposalBatch {
  proposalBatchId: string;
  reconciliationBatchId: string;
  checkpoint: string;
  cutoff: string;
  outcome: "proposals" | "no_change";
  proposals: CrmProposal[];
}

function canonicalJson(value: JsonValue): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  return `{${Object.entries(value)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`)
    .join(",")}}`;
}

function stableId(prefix: string, ...parts: string[]): string {
  const hash = createHash("sha256");
  for (const part of parts) hash.update(part).update("\0");
  return `${prefix}_${hash.digest("hex")}`;
}

function proposalField(operation: CrmProposalOperation): string | undefined {
  return operation.kind === "set_property"
    ? operation.propertyName
    : undefined;
}

function validateMatch(match: ProposalMatch, operation: CrmProposalOperation): void {
  if (match.status === "matched" && match.candidates.length !== 1) {
    throw new Error("A matched CRM proposal requires exactly one candidate.");
  }
  if (match.status === "ambiguous" && match.candidates.length < 2) {
    throw new Error("An ambiguous CRM proposal requires at least two candidates.");
  }
  if (match.status === "incomplete" && match.missingInformation.length === 0) {
    throw new Error("An incomplete CRM proposal must identify missing information.");
  }
  if (match.status === "create" && match.candidates.length !== 0) {
    throw new Error("A create proposal cannot retain a matched candidate.");
  }
  if (operation.kind === "create_record" && match.status !== "create") {
    throw new Error("Record creation must use create matching status.");
  }
  if (operation.kind !== "create_record" && match.status === "create") {
    throw new Error("Create matching status requires a record-creation operation.");
  }
}

function applicableReviewPreferences(
  draft: ProposalDraft,
  reviewHistory: readonly ReviewPreference[],
): ReviewPreference[] {
  return reviewHistory.filter(preference => {
    if (preference.proposalKind !== draft.operation.kind) return false;
    if (preference.sourceType && preference.sourceType !== draft.sourceType) {
      return false;
    }
    if (
      preference.matchingPattern &&
      preference.matchingPattern !== draft.matchingPattern
    ) {
      return false;
    }
    const field = proposalField(draft.operation);
    return !preference.crmField || preference.crmField === field;
  });
}

function reviewApplication(preferences: ReviewPreference[]) {
  const byInstruction = new Map<string, string[]>();
  for (const preference of preferences) {
    const ids = byInstruction.get(preference.instruction) ?? [];
    ids.push(preference.decisionId);
    byInstruction.set(preference.instruction, ids);
  }
  return {
    appliedReviewDecisionIds:
      byInstruction.size === 1
        ? preferences.map(preference => preference.decisionId).sort()
        : [],
    reviewConflicts:
      byInstruction.size > 1
        ? [
            {
              decisionIds: preferences
                .map(preference => preference.decisionId)
                .sort(),
              instructions: [...byInstruction.keys()].sort(),
            },
          ]
        : [],
  };
}

export function materializeProposalBatch(input: {
  reconciliation: CrmReconciliationBatch;
  draftsByDeltaId: Readonly<Record<string, ProposalBuilderOutput>>;
  reviewHistory: readonly ReviewPreference[];
}): CrmProposalBatch {
  const proposals = new Map<string, CrmProposal>();
  const deltas = [...input.reconciliation.deltas].sort((left, right) =>
    left.deltaId.localeCompare(right.deltaId),
  );
  for (const delta of deltas) {
    const output = proposalBuilderOutputSchema.parse(
      input.draftsByDeltaId[delta.deltaId] ?? { proposals: [] },
    );
    for (const draft of output.proposals) {
      validateMatch(draft.match, draft.operation);
      const targetIdentity = draft.match.candidates
        .map(candidate => candidate.recordId)
        .sort()
        .join(",");
      const operationIdentity = canonicalJson({ ...draft.operation });
      const lineageId = stableId(
        "crm_lineage",
        delta.deltaId,
        draft.match.objectType,
        targetIdentity,
        operationIdentity,
      );
      const preferences = applicableReviewPreferences(draft, input.reviewHistory);
      const review = reviewApplication(preferences);
      proposals.set(lineageId, {
        proposalId: stableId("crm_proposal", lineageId, "1"),
        lineageId,
        version: 1,
        scheduled: true,
        createdAt: input.reconciliation.cutoff,
        match: draft.match,
        operation: draft.operation,
        reason: draft.reason,
        sourceType: draft.sourceType,
        matchingPattern: draft.matchingPattern,
        sourceEvidence: {
          sourceId: delta.sourceId,
          slug: delta.slug,
          versionId: delta.versionId,
          revisedAt: delta.revisedAt,
          deltaId: delta.deltaId,
          contentFingerprint: delta.contentFingerprint,
          excerpt: draft.evidenceExcerpt,
        },
        reviewStatus:
          draft.match.status === "matched" || draft.match.status === "create"
            ? "pending"
            : "blocked",
        ...review,
      });
    }
  }
  const ordered = [...proposals.values()].sort((left, right) =>
    left.proposalId.localeCompare(right.proposalId),
  );
  return {
    proposalBatchId: stableId(
      "crm_proposal_batch",
      input.reconciliation.batchId,
    ),
    reconciliationBatchId: input.reconciliation.batchId,
    checkpoint: input.reconciliation.checkpoint,
    cutoff: input.reconciliation.cutoff,
    outcome: ordered.length > 0 ? "proposals" : "no_change",
    proposals: ordered,
  };
}

export function proposalBuilderPrompt(
  delta: GBrainReconciliationDelta,
  reviewHistory: readonly ReviewPreference[],
): string {
  return JSON.stringify({
    sourceRevision: delta,
    reviewHistory,
  });
}
