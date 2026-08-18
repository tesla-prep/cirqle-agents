import { paymentDraftProviderSchema } from "../payment-draft-domain.js";
import type {
  JeffSubmissionResponse,
  JeffSubmissionState,
} from "./contracts.js";
import {
  JeffGBrainClient,
  type JeffStoredSubmission,
  type LegacyInvoiceProjection,
} from "./gbrain-client.js";
import { stableKey } from "./identifiers.js";

function nextAction(state: JeffSubmissionState): JeffSubmissionResponse["nextAction"] {
  if (state === "awaiting_clarification") return "requester_clarification";
  if (state === "awaiting_finance_review") return "finance_review";
  if (state === "drafted" || state === "awaiting_payment_status") return "track_payment";
  if (state === "operator_required" || state === "failed") return "operator";
  if (state === "payment_sent" || state === "cancelled") return "none";
  return "wait";
}

export class JeffSubmissionSynchronizer {
  constructor(private readonly target: JeffGBrainClient) {}

  async synchronize(
    submissionId: string,
    runId: string,
    owner: string,
  ): Promise<JeffSubmissionResponse> {
    const projection = await this.target.loadLegacyProjection(runId, {
      channel: "mcp",
      actorId: owner,
    });
    let submission = await this.target.getSubmission(submissionId);
    const currentRevision = await this.target.getSubmissionRevision(submissionId);
    const eventKey = projection.inputRevisionId ?? projection.state;
    const data = {
      ...currentRevision.data,
      schemaVersion: "1",
      legacyRunId: runId,
      legacyActorId: owner,
      missingItems: projection.missingItems,
      questions: projection.questions,
      providerOptions: projection.providerOptions,
    };

    if (projection.state === "awaiting_clarification") {
      await this.target.publishStatus({
        submissionId,
        expectedRevision: submission.revision,
        idempotencyKey: stableKey("status", submissionId, "clarification", eventKey),
        kind: "clarification_required",
        state: "awaiting_clarification",
        data,
      });
    } else if (projection.state === "awaiting_provider") {
      await this.target.publishStatus({
        submissionId,
        expectedRevision: submission.revision,
        idempotencyKey: stableKey("status", submissionId, "finance", eventKey),
        kind: "finance_review_required",
        state: "awaiting_finance_review",
        data: {
          ...data,
          decision: "Choose exactly one payment-draft provider.",
        },
      });
    } else if (projection.state === "completed" && projection.draft) {
      const provider = paymentDraftProviderSchema.parse(projection.draft.provider);
      await this.target.recordTrackedDraft({
        submissionId,
        expectedRevision: submission.revision,
        idempotencyKey: stableKey("draft", submissionId, eventKey),
        provider,
        draftReference: projection.draft.draftReference,
        state: "drafted",
        observedAt: new Date().toISOString(),
      });
      await this.target.publishStatus({
        submissionId,
        expectedRevision: submission.revision,
        idempotencyKey: stableKey("status", submissionId, "drafted", eventKey),
        kind: "draft_created",
        state: "drafted",
        data: {
          ...data,
          provider,
          draftReference: projection.draft.draftReference,
        },
      });
    } else if (projection.state === "completed") {
      await this.target.publishStatus({
        submissionId,
        expectedRevision: submission.revision,
        idempotencyKey: stableKey("status", submissionId, "draft_missing", eventKey),
        kind: "draft_missing",
        state: "operator_required",
        data,
        terminalOutcome: "operator_required",
      });
    } else if (projection.state === "cancelled") {
      await this.target.publishStatus({
        submissionId,
        expectedRevision: submission.revision,
        idempotencyKey: stableKey("status", submissionId, "cancelled", eventKey),
        kind: "cancelled",
        state: "cancelled",
        data,
        terminalOutcome: "cancelled",
      });
    } else if (projection.state === "operator_required" || projection.state === "not_invoice") {
      await this.target.publishStatus({
        submissionId,
        expectedRevision: submission.revision,
        idempotencyKey: stableKey("status", submissionId, "operator", eventKey),
        kind: "operator_required",
        state: "operator_required",
        data,
        terminalOutcome: "operator_required",
      });
    } else if (projection.state === "failed") {
      await this.target.publishStatus({
        submissionId,
        expectedRevision: submission.revision,
        idempotencyKey: stableKey("status", submissionId, "failed", eventKey),
        kind: "failed",
        state: "failed",
        data,
        terminalOutcome: "failed",
      });
    } else {
      const state = projection.state === "creating_draft"
        ? "creating_draft"
        : "analyzing";
      if (submission.state !== state) {
        await this.target.appendSubmissionRevision({
          submissionId,
          expectedRevision: submission.revision,
          idempotencyKey: stableKey("progress", submissionId, state, eventKey),
          state,
          data,
        });
      }
    }

    submission = await this.target.getSubmission(submissionId);
    return this.response(submission, projection);
  }

  response(
    submission: JeffStoredSubmission,
    projection: LegacyInvoiceProjection,
    trackedStatus: "drafted" | "payment_sent" | "missing" = "drafted",
  ): JeffSubmissionResponse {
    return {
      schemaVersion: "1",
      submissionId: submission.submissionId,
      paymentRequestId: submission.paymentRequestId,
      revision: submission.revision,
      state: submission.state,
      nextAction: nextAction(submission.state),
      missingItems: projection.missingItems,
      questions: projection.questions,
      providerOptions: projection.providerOptions,
      messages: projection.messages.map(message => message.text),
      duplicate: false,
      ...(projection.draft
        ? {
            draft: {
              provider: projection.draft.provider,
              draftReference: projection.draft.draftReference,
              status: submission.state === "payment_sent" ? "payment_sent" : trackedStatus,
            },
          }
        : {}),
    };
  }
}
