import { MaxTurnsExceededError } from "@openai/agents";
import { ApplicationFailure } from "@temporalio/common";
import { Bot, GrammyError } from "grammy";

import {
  InvoiceHttpError,
} from "./http-client.js";
import { InvoiceWorkerClient } from "./worker-client.js";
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
  PaymentDraftToolError,
  type PaymentDraftErrorCode,
} from "../payment-draft-domain.js";
import type {
  DraftOperatorReason,
  InvoiceWorkflowActivities,
} from "./workflow-contracts.js";

interface InvoiceActivityDependencies {
  invoiceApi: InvoiceWorkerClient;
  runtime: InvoiceAgentRuntime;
  agent: ReturnType<typeof createInvoiceRecognitionAgent>;
  mcp: InvoiceMcpConnections;
  telegramBot: Bot;
}

function invoiceApiFailure(error: InvoiceHttpError): ApplicationFailure {
  switch (error.code) {
    case "auth":
      return ApplicationFailure.nonRetryable("Invoice API authorization failed.", "invoice_api_auth");
    case "contract":
      return ApplicationFailure.nonRetryable("Invoice API contract failed.", "invoice_api_contract");
    case "invalid_input":
    case "not_found":
    case "conflict":
      return ApplicationFailure.nonRetryable("Invoice API input was rejected.", "invoice_api_invalid_input");
    case "timeout":
    case "unavailable":
      return ApplicationFailure.retryable("Invoice API is unavailable.", "invoice_api_unavailable");
  }
}

function analysisFailure(error: unknown): ApplicationFailure {
  if (error instanceof InvoiceHttpError) {
    return invoiceApiFailure(error);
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

async function persistInvoiceApiOutcome<T>(
  operation: () => Promise<T>,
  failureMessage: string,
): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    throw error instanceof InvoiceHttpError
      ? invoiceApiFailure(error)
      : ApplicationFailure.retryable(failureMessage, "invoice_api_unavailable");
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
  errorCode: PaymentDraftErrorCode,
): DraftOperatorReason {
  if (errorCode.endsWith("_auth_unavailable")) return "auth";
  if (errorCode === "idempotency_conflict") return "idempotency";
  if (
    errorCode === "draft_creation_in_progress" ||
    errorCode === "revolut_counterparty_creation_in_progress"
  ) return "in_progress";
  if (errorCode.endsWith("_outcome_unknown")) return "unknown_outcome";
  if (errorCode.endsWith("_verification_failed")) return "verification";
  if (errorCode === "invalid_params" || errorCode.endsWith("_details_required")) {
    return "unsupported_data";
  }
  return "provider";
}

export function createInvoiceActivities(
  dependencies: InvoiceActivityDependencies,
): InvoiceWorkflowActivities {
  return {
    async recordInvoiceRunState(input) {
      try {
        await dependencies.invoiceApi.recordRunState(input);
      } catch (error) {
        throw error instanceof InvoiceHttpError
          ? invoiceApiFailure(error)
          : ApplicationFailure.retryable("Run state could not be recorded.", "invoice_api_unavailable");
      }
    },

    async analyzeInvoice(input) {
      try {
        const analysisInput = await dependencies.invoiceApi.loadAnalysisInput(input);
        if (analysisInput.inputRevisionId !== input.inputRevisionId) {
          throw ApplicationFailure.nonRetryable(
            "Invoice revision does not match Activity input.",
            "analysis_invalid_input",
          );
        }
        const run = await dependencies.runtime.run(
          dependencies.agent,
          serializeAgentInput(analysisInput),
          input.inputRevisionId,
        );
        return await dependencies.invoiceApi.saveAnalysisResult({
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
        return await dependencies.invoiceApi.prepareReview(input);
      } catch (error) {
        throw error instanceof InvoiceHttpError
          ? invoiceApiFailure(error)
          : ApplicationFailure.retryable("Invoice review could not be prepared.", "invoice_api_unavailable");
      }
    },

    async validateInvoiceApproval(input) {
      try {
        return await dependencies.invoiceApi.validateApproval(input);
      } catch (error) {
        throw error instanceof InvoiceHttpError
          ? invoiceApiFailure(error)
          : ApplicationFailure.nonRetryable("Approval validation failed.", "approval_invalid");
      }
    },

    async createPaymentDraft(input) {
      try {
        if (!dependencies.mcp.enabledPaymentDraftProviders.has(input.provider)) {
          return await persistSideEffectOutcome(
            async () => await dependencies.invoiceApi.saveDraftOperatorRequired({
              runId: input.runId,
              snapshotId: input.snapshotId,
              inputRevisionId: input.inputRevisionId,
              provider: input.provider,
              reason: "provider",
            }),
            "Disabled provider outcome could not be recorded.",
            "draft_unknown_outcome",
          );
        }
        const approval = await dependencies.invoiceApi.validateApproval(input);
        if (approval.status !== "valid") {
          throw ApplicationFailure.nonRetryable(
            "Approval no longer matches the invoice revision.",
            "approval_invalid",
          );
        }
        const draftInput = await dependencies.invoiceApi.loadApprovedDraftInput(input);
        if (draftInput.provider !== input.provider) {
          throw ApplicationFailure.nonRetryable(
            "Approved provider does not match Activity input.",
            "approval_invalid",
          );
        }
        const result = await dependencies.mcp.createInvoicePaymentDraft({
          provider: input.provider,
          inputRevisionId: input.inputRevisionId,
          invoice: draftInput.invoice,
          ...(draftInput.transferReasonCode
            ? { transferReasonCode: draftInput.transferReasonCode }
            : {}),
        });
        return await persistSideEffectOutcome(
          async () => await dependencies.invoiceApi.saveDraftCreated({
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
        if (error instanceof InvoiceHttpError) {
          throw invoiceApiFailure(error);
        }
        if (error instanceof PaymentDraftToolError) {
          if (
            error.code === "draft_creation_in_progress" ||
            error.code === "revolut_counterparty_creation_in_progress" ||
            error.code === "rate_limited"
          ) {
            throw ApplicationFailure.retryable(
              "Payment draft provider is not ready.",
              "draft_transient",
            );
          }
          if (error.code.endsWith("_details_required")) {
            const clarification = parseBankingClarification(error.details);
            if (clarification) {
              return await persistSideEffectOutcome(
                async () => await dependencies.invoiceApi.saveDraftClarification({
                  runId: input.runId,
                  snapshotId: input.snapshotId,
                  inputRevisionId: input.inputRevisionId,
                  provider: input.provider,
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
                async () => await dependencies.invoiceApi.saveDraftClarification({
                  runId: input.runId,
                  snapshotId: input.snapshotId,
                  inputRevisionId: input.inputRevisionId,
                  provider: input.provider,
                  kind: "transfer_reason",
                  transferReasonOptions: options,
                }),
                "Draft clarification could not be recorded.",
                "draft_unknown_outcome",
              );
            }
          }
          return await persistSideEffectOutcome(
            async () => await dependencies.invoiceApi.saveDraftOperatorRequired({
              runId: input.runId,
              snapshotId: input.snapshotId,
              inputRevisionId: input.inputRevisionId,
              provider: input.provider,
              reason: operatorReason(error.code),
            }),
            "Draft operator outcome could not be recorded.",
            "draft_unknown_outcome",
          );
        }
        if (error instanceof McpIntegrationError) {
          return await persistSideEffectOutcome(
            async () => await dependencies.invoiceApi.saveDraftOperatorRequired({
              runId: input.runId,
              snapshotId: input.snapshotId,
              inputRevisionId: input.inputRevisionId,
              provider: input.provider,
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
          async () => await dependencies.invoiceApi.saveDraftOperatorRequired({
            runId: input.runId,
            snapshotId: input.snapshotId,
            inputRevisionId: input.inputRevisionId,
            provider: input.provider,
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
        reservation = await dependencies.invoiceApi.reserveDelivery(input);
      } catch (error) {
        throw error instanceof InvoiceHttpError
          ? invoiceApiFailure(error)
          : ApplicationFailure.retryable("Delivery could not be reserved.", "invoice_api_unavailable");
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
        await persistInvoiceApiOutcome(
          async () => await dependencies.invoiceApi.confirmDelivery({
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
            async () => await dependencies.invoiceApi.markDeliveryRejected({
              ...input,
              reservationToken: reservation.reservationToken,
            }),
            "Rejected delivery could not be recorded.",
            "delivery_ambiguous",
          );
          return { status: "operator_required" };
        }
        await persistSideEffectOutcome(
          async () => await dependencies.invoiceApi.markDeliveryAmbiguous({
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
        return await dependencies.invoiceApi.finalizeRun(input);
      } catch (error) {
        throw error instanceof InvoiceHttpError
          ? invoiceApiFailure(error)
          : ApplicationFailure.retryable("Invoice run could not be finalized.", "invoice_api_unavailable");
      }
    },
  };
}
