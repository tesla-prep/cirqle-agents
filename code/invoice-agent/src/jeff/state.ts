import { z } from "zod";

import { paymentDraftProviderSchema } from "../payment-draft-domain.js";
import { runIdSchema, snapshotIdSchema, inputRevisionIdSchema } from "../invoice/identifiers.js";
import { jeffOperatorReasonSchema, type JeffCommand, type JeffSubmissionResponse } from "./contracts.js";
import type { JeffStoredSubmission } from "./gbrain-client.js";

export const jeffConversationSchema = z.object({
  callerClientId: z.string(),
  pendingCommandId: z.string().nullable().default(null),
  approvedProvider: paymentDraftProviderSchema.nullable().default(null),
  invoiceReference: z.object({ runId: runIdSchema, snapshotId: snapshotIdSchema, inputRevisionId: inputRevisionIdSchema }).strict().optional(),
  conversation: z.array(z.object({ role: z.enum(["user", "assistant"]), text: z.string().max(100_000) }).strict()).max(20).default([]),
  question: z.string().max(20_000).default(""),
  lastObservedAt: z.string().datetime().optional(),
  draft: z.object({ provider: paymentDraftProviderSchema, draftReference: z.string(), status: z.enum(["drafted", "payment_sent", "missing"]) }).strict().optional(),
  operatorReason: jeffOperatorReasonSchema.optional(),
}).passthrough();
export type JeffConversation = z.infer<typeof jeffConversationSchema>;

export class JeffConflictError extends Error {}

export function assertJeffCommandAllowed(state: JeffStoredSubmission, data: JeffConversation, command: JeffCommand): void {
  if (data.pendingCommandId || state.terminalOutcome) throw new JeffConflictError();
  const allowed: Record<JeffCommand["action"], readonly string[]> = {
    submit: ["received"],
    answer: ["awaiting_clarification", "awaiting_finance_review"],
    // Finance may change the bank until a draft exists.
    "choose-provider": ["awaiting_finance_review", "awaiting_clarification"],
    cancel: ["received", "awaiting_clarification", "awaiting_finance_review"],
    "provider-status": ["drafted", "awaiting_payment_status"],
  };
  if (!allowed[command.action].includes(state.state)) throw new JeffConflictError();
  if (command.action === "submit") {
    if (command.input.paymentRequestId !== state.paymentRequestId) throw new JeffConflictError();
  } else if (command.input.expectedRevision !== state.revision) throw new JeffConflictError();
  if ((command.action === "cancel" || command.action === "choose-provider") && data.draft) throw new JeffConflictError();
  if (command.action === "provider-status") {
    const observation = command.input;
    if (!data.draft || observation.provider !== data.draft.provider || observation.draftReference !== data.draft.draftReference ||
      (data.lastObservedAt && Date.parse(observation.observedAt) <= Date.parse(data.lastObservedAt)) ||
      Date.parse(observation.observedAt) > Date.now() + 60_000) throw new JeffConflictError();
  }
}

export function jeffSubmissionResponse(state: JeffStoredSubmission, data: JeffConversation): JeffSubmissionResponse {
  const nextAction = data.pendingCommandId ? "wait"
    : state.state === "awaiting_clarification" ? "requester_clarification"
    : state.state === "awaiting_finance_review" ? "finance_review"
    : ["drafted", "awaiting_payment_status"].includes(state.state) ? "track_payment"
    : ["failed", "operator_required"].includes(state.state) ? "operator"
    : ["payment_sent", "cancelled"].includes(state.state) ? "none" : "wait";
  return {
    schemaVersion: "1", submissionId: state.submissionId, paymentRequestId: state.paymentRequestId,
    revision: state.revision, state: state.state, nextAction,
    missingItems: nextAction === "requester_clarification" ? ["invoiceDetails"] : [],
    questions: nextAction === "requester_clarification" && data.question
      ? [{ field: "invoiceDetails", question: data.question }] : [],
    providerOptions: nextAction === "finance_review" ? ["revolut", "mercury", "wise"] : [],
    messages: [], duplicate: false,
    ...(data.draft ? { draft: data.draft } : {}),
    selectedProvider: data.approvedProvider,
    ...(nextAction === "operator" && data.operatorReason ? { operatorReason: data.operatorReason } : {}),
  };
}
