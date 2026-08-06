import { MaxTurnsExceededError } from "@openai/agents";
import { ApplicationFailure } from "@temporalio/common";
import { Bot, GrammyError } from "grammy";

import {
  SnapshotClientError,
} from "../invoice-snapshots/snapshot-http-client.js";
import { InvoiceWorkerSnapshotClient } from "../invoice-snapshots/invoice-worker-snapshot-client.js";
import { serializeAgentInput } from "../invoice-input.js";
import { createInvoiceRecognitionAgent } from "../invoice-recognition-agent.js";
import {
  InvoiceAgentRuntime,
  InvoiceEvidenceError,
} from "../invoice-runtime.js";
import {
  InvoiceMcpConnections,
  McpIntegrationError,
} from "../mcp-clients.js";
import {
  parseBankingClarification,
  parseTransferReasonOptions,
  RevolutDraftToolError,
  type RevolutDraftErrorCode,
} from "../revolut-draft-domain.js";
import type {
  DraftOperatorReason,
  InvoiceWorkflowActivities,
} from "./invoice-workflow-contracts.js";

interface InvoiceActivityDependencies {
  snapshot: InvoiceWorkerSnapshotClient;
  runtime: InvoiceAgentRuntime;
  agent: ReturnType<typeof createInvoiceRecognitionAgent>;
  mcp: InvoiceMcpConnections;
  telegramBot: Bot;
}

function snapshotFailure(error: SnapshotClientError): ApplicationFailure {
  switch (error.code) {
    case "auth":
      return ApplicationFailure.nonRetryable("Snapshot authorization failed.", "snapshot_auth");
    case "contract":
      return ApplicationFailure.nonRetryable("Snapshot contract failed.", "snapshot_contract");
    case "invalid_input":
    case "conflict":
      return ApplicationFailure.nonRetryable("Snapshot input was rejected.", "snapshot_invalid_input");
    case "timeout":
    case "unavailable":
      return ApplicationFailure.retryable("Snapshot service is unavailable.", "snapshot_unavailable");
  }
}

function analysisFailure(error: unknown): ApplicationFailure {
  if (error instanceof SnapshotClientError) {
    return snapshotFailure(error);
  }
  if (
    error instanceof InvoiceEvidenceError ||
    error instanceof MaxTurnsExceededError ||
    (error instanceof McpIntegrationError && error.code === "invalid_output")
  ) {
    return ApplicationFailure.nonRetryable("Invoice analysis contract failed.", "analysis_contract");
  }
  if (error instanceof McpIntegrationError && error.code === "auth") {
    return ApplicationFailure.nonRetryable("Invoice analysis authorization failed.", "analysis_invalid_input");
  }
  return ApplicationFailure.retryable("Invoice analysis dependency is unavailable.", "analysis_transient");
}

async function persistSnapshotOutcome<T>(
  operation: () => Promise<T>,
  failureMessage: string,
): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    throw error instanceof SnapshotClientError
      ? snapshotFailure(error)
      : ApplicationFailure.retryable(failureMessage, "snapshot_unavailable");
  }
}

async function persistSideEffectOutcome<T>(
  operation: () => Promise<T>,
  failureMessage: string,
  errorType: "draft_unknown_outcome" | "delivery_ambiguous",
): Promise<T> {
  try {
    return await operation();
  } catch {
    throw ApplicationFailure.nonRetryable(failureMessage, errorType);
  }
}

function operatorReason(
  errorCode: RevolutDraftErrorCode,
): DraftOperatorReason {
  switch (errorCode) {
    case "revolut_auth_unavailable":
      return "auth";
    case "idempotency_conflict":
      return "idempotency";
    case "draft_creation_in_progress":
    case "revolut_counterparty_creation_in_progress":
      return "in_progress";
    case "revolut_counterparty_outcome_unknown":
    case "revolut_draft_outcome_unknown":
      return "unknown_outcome";
    case "revolut_counterparty_verification_failed":
    case "revolut_draft_verification_failed":
      return "verification";
    case "invalid_params":
    case "revolut_counterparty_details_required":
      return "unsupported_data";
    default:
      return "provider";
  }
}

export function createInvoiceActivities(
  dependencies: InvoiceActivityDependencies,
): InvoiceWorkflowActivities {
  return {
    async recordInvoiceRunState(input) {
      try {
        await dependencies.snapshot.recordRunState(input);
      } catch (error) {
        throw error instanceof SnapshotClientError
          ? snapshotFailure(error)
          : ApplicationFailure.retryable("Run state could not be recorded.", "snapshot_unavailable");
      }
    },

    async analyzeInvoice(input) {
      try {
        const analysisInput = await dependencies.snapshot.loadAnalysisInput(input);
        if (analysisInput.inputRevisionId !== input.inputRevisionId) {
          throw ApplicationFailure.nonRetryable(
            "Snapshot revision does not match Activity input.",
            "analysis_invalid_input",
          );
        }
        const run = await dependencies.runtime.run(
          dependencies.agent,
          serializeAgentInput(analysisInput),
          input.inputRevisionId,
        );
        return await dependencies.snapshot.saveAnalysisResult({
          ...input,
          result: run.result,
        });
      } catch (error) {
        if (error instanceof ApplicationFailure) {
          throw error;
        }
        throw analysisFailure(error);
      }
    },

    async prepareInvoiceReview(input) {
      try {
        return await dependencies.snapshot.prepareReview(input);
      } catch (error) {
        throw error instanceof SnapshotClientError
          ? snapshotFailure(error)
          : ApplicationFailure.retryable("Invoice review could not be prepared.", "snapshot_unavailable");
      }
    },

    async validateInvoiceApproval(input) {
      try {
        return await dependencies.snapshot.validateApproval(input);
      } catch (error) {
        throw error instanceof SnapshotClientError
          ? snapshotFailure(error)
          : ApplicationFailure.nonRetryable("Approval validation failed.", "approval_invalid");
      }
    },

    async createRevolutDraft(input) {
      try {
        const approval = await dependencies.snapshot.validateApproval(input);
        if (approval.status !== "valid") {
          throw ApplicationFailure.nonRetryable(
            "Approval no longer matches the invoice revision.",
            "approval_invalid",
          );
        }
        const draftInput = await dependencies.snapshot.loadApprovedDraftInput(input);
        const result = await dependencies.mcp.createRevolutInvoicePaymentDraft({
          inputRevisionId: input.inputRevisionId,
          invoice: draftInput.invoice,
          ...(draftInput.transferReasonCode
            ? { transferReasonCode: draftInput.transferReasonCode }
            : {}),
        });
        return await persistSideEffectOutcome(
          async () => await dependencies.snapshot.saveDraftCreated({
            runId: input.runId,
            snapshotId: input.snapshotId,
            inputRevisionId: input.inputRevisionId,
            result,
          }),
          "Draft result could not be recorded.",
          "draft_unknown_outcome",
        );
      } catch (error) {
        if (error instanceof ApplicationFailure) {
          throw error;
        }
        if (error instanceof SnapshotClientError) {
          throw snapshotFailure(error);
        }
        if (error instanceof RevolutDraftToolError) {
          if (error.code === "revolut_counterparty_details_required") {
            const clarification = parseBankingClarification(error.details);
            if (clarification) {
              return await persistSideEffectOutcome(
                async () => await dependencies.snapshot.saveDraftClarification({
                  runId: input.runId,
                  snapshotId: input.snapshotId,
                  inputRevisionId: input.inputRevisionId,
                  kind: "banking",
                  fields: clarification.fields,
                  questions: clarification.questions,
                }),
                "Draft clarification could not be recorded.",
                "draft_unknown_outcome",
              );
            }
          }
          if (error.code === "revolut_transfer_reason_required") {
            const options = parseTransferReasonOptions(error.details);
            if (options) {
              return await persistSideEffectOutcome(
                async () => await dependencies.snapshot.saveDraftClarification({
                  runId: input.runId,
                  snapshotId: input.snapshotId,
                  inputRevisionId: input.inputRevisionId,
                  kind: "transfer_reason",
                  transferReasonOptions: options,
                }),
                "Draft clarification could not be recorded.",
                "draft_unknown_outcome",
              );
            }
          }
          return await persistSideEffectOutcome(
            async () => await dependencies.snapshot.saveDraftOperatorRequired({
              runId: input.runId,
              snapshotId: input.snapshotId,
              inputRevisionId: input.inputRevisionId,
              reason: operatorReason(error.code),
            }),
            "Draft operator outcome could not be recorded.",
            "draft_unknown_outcome",
          );
        }
        if (error instanceof McpIntegrationError) {
          return await persistSideEffectOutcome(
            async () => await dependencies.snapshot.saveDraftOperatorRequired({
              runId: input.runId,
              snapshotId: input.snapshotId,
              inputRevisionId: input.inputRevisionId,
              reason:
                error.code === "auth"
                  ? "auth"
                  : error.code === "invalid_output"
                    ? "invalid_output"
                    : "unknown_outcome",
            }),
            "Draft operator outcome could not be recorded.",
            "draft_unknown_outcome",
          );
        }
        return await persistSideEffectOutcome(
          async () => await dependencies.snapshot.saveDraftOperatorRequired({
            runId: input.runId,
            snapshotId: input.snapshotId,
            inputRevisionId: input.inputRevisionId,
            reason: "unknown_outcome",
          }),
          "Draft operator outcome could not be recorded.",
          "draft_unknown_outcome",
        );
      }
    },

    async deliverInvoiceMessage(input) {
      let reservation;
      try {
        reservation = await dependencies.snapshot.reserveDelivery(input);
      } catch (error) {
        throw error instanceof SnapshotClientError
          ? snapshotFailure(error)
          : ApplicationFailure.retryable("Delivery could not be reserved.", "snapshot_unavailable");
      }
      if (reservation.status === "confirmed") {
        return { status: "delivered" };
      }
      if (reservation.status === "operator_required") {
        return { status: "operator_required" };
      }

      try {
        const message = await dependencies.telegramBot.api.sendMessage(
          reservation.telegramChatId,
          reservation.text,
        );
        await persistSnapshotOutcome(
          async () => await dependencies.snapshot.confirmDelivery({
            ...input,
            reservationToken: reservation.reservationToken,
            telegramMessageId: message.message_id,
          }),
          "Delivery confirmation could not be recorded.",
        );
        return { status: "delivered" };
      } catch (error) {
        if (error instanceof GrammyError) {
          await persistSideEffectOutcome(
            async () => await dependencies.snapshot.markDeliveryRejected({
              ...input,
              reservationToken: reservation.reservationToken,
            }),
            "Rejected delivery could not be recorded.",
            "delivery_ambiguous",
          );
          return { status: "operator_required" };
        }
        await persistSideEffectOutcome(
          async () => await dependencies.snapshot.markDeliveryAmbiguous({
            ...input,
            reservationToken: reservation.reservationToken,
          }),
          "Ambiguous delivery could not be recorded.",
          "delivery_ambiguous",
        );
        return { status: "operator_required" };
      }
    },

    async finalizeInvoiceRun(input) {
      try {
        return await dependencies.snapshot.finalizeRun(input);
      } catch (error) {
        throw error instanceof SnapshotClientError
          ? snapshotFailure(error)
          : ApplicationFailure.retryable("Invoice run could not be finalized.", "snapshot_unavailable");
      }
    },
  };
}
