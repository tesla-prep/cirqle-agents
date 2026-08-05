import type { ClarificationStore } from "./clarification-store.js";
import type { InvoiceData, InvoiceSource } from "./invoice-domain.js";
import {
  McpIntegrationError,
  type InvoiceMcpConnections,
} from "./mcp-clients.js";
import {
  parseBankingClarification,
  parseTransferReasonOptions,
  RevolutDraftToolError,
  type RevolutDraftErrorCode,
  type TransferReasonOption,
} from "./revolut-draft-domain.js";

type OperatorReason =
  | "auth"
  | "idempotency"
  | "in_progress"
  | "invalid_output"
  | "provider"
  | "unknown_outcome"
  | "unsupported_data"
  | "verification";

export type RevolutDraftWorkflowResult =
  | {
      kind: "draft_created";
      inputRevisionId: string;
      draftId: string;
      idempotentReplay: boolean;
    }
  | { kind: "banking_clarification"; questions: string[] }
  | {
      kind: "transfer_reason_required";
      options: TransferReasonOption[];
      invalidSelection: boolean;
    }
  | { kind: "operator_required"; reason: OperatorReason };

function operatorReason(errorCode: RevolutDraftErrorCode): OperatorReason {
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

export class RevolutDraftWorkflow {
  private readonly clarificationStore: ClarificationStore;
  private readonly mcpConnections: InvoiceMcpConnections;

  constructor(
    clarificationStore: ClarificationStore,
    mcpConnections: InvoiceMcpConnections,
  ) {
    this.clarificationStore = clarificationStore;
    this.mcpConnections = mcpConnections;
  }

  async create(options: {
    chatId: number;
    inputRevisionId: string;
    invoice: InvoiceData;
    source: InvoiceSource;
    transferReasonCode?: string;
    signal?: AbortSignal;
  }): Promise<RevolutDraftWorkflowResult> {
    options.signal?.throwIfAborted();

    try {
      const result =
        await this.mcpConnections.createRevolutInvoicePaymentDraft(options);
      await this.clarificationStore.clear(options.chatId);
      return {
        kind: "draft_created",
        inputRevisionId: result.inputRevisionId,
        draftId: result.draftId,
        idempotentReplay: result.idempotentReplay,
      };
    } catch (error) {
      if (error instanceof RevolutDraftToolError) {
        const recoverable = await this.recover(error, options);
        if (recoverable) {
          return recoverable;
        }

        await this.clarificationStore.clear(options.chatId);
        return {
          kind: "operator_required",
          reason: operatorReason(error.code),
        };
      }

      await this.clarificationStore.clear(options.chatId);
      if (error instanceof McpIntegrationError) {
        return {
          kind: "operator_required",
          reason:
            error.code === "auth"
              ? "auth"
              : error.code === "invalid_output"
                ? "invalid_output"
                : "unknown_outcome",
        };
      }
      return { kind: "operator_required", reason: "unknown_outcome" };
    }
  }

  private async recover(
    error: RevolutDraftToolError,
    options: {
      chatId: number;
      inputRevisionId: string;
      invoice: InvoiceData;
      source: InvoiceSource;
    },
  ): Promise<RevolutDraftWorkflowResult | undefined> {
    if (error.code === "revolut_counterparty_details_required") {
      const clarification = parseBankingClarification(error.details);
      if (clarification && clarification.questions.length > 0) {
        await this.clarificationStore.setBanking({
          chatId: options.chatId,
          inputRevisionId: options.inputRevisionId,
          source: options.source,
          invoice: options.invoice,
          fields: clarification.fields,
          questions: clarification.questions,
        });
        return {
          kind: "banking_clarification",
          questions: clarification.questions.map(
            (question) => `${question.field}: ${question.question}`,
          ),
        };
      }
    }

    if (error.code === "revolut_transfer_reason_required") {
      const transferReasonOptions = parseTransferReasonOptions(error.details);
      if (transferReasonOptions) {
        await this.clarificationStore.setTransferReason({
          chatId: options.chatId,
          inputRevisionId: options.inputRevisionId,
          source: options.source,
          invoice: options.invoice,
          transferReasonOptions,
        });
        return {
          kind: "transfer_reason_required",
          options: transferReasonOptions,
          invalidSelection: false,
        };
      }
    }

    return undefined;
  }
}
