import type {
  ApprovalId,
  CommandId,
  DeliveryId,
  InputRevisionId,
  RunId,
  SnapshotId,
} from "./identifiers.js";
import type { PaymentDraftProvider } from "../payment-draft-domain.js";

export const INVOICE_WORKFLOW_NAME = "invoiceWorkflow";
export const INVOICE_WORKFLOW_QUERY = "getInvoiceWorkflowStatus";
export const INVOICE_WORKFLOW_SIGNALS = {
  clarification: "invoiceClarification",
  approval: "invoiceApproval",
  rejection: "invoiceRejection",
  cancellation: "invoiceCancellation",
} as const;

export const INVOICE_WORKFLOW_STATES = [
  "queued",
  "analyzing",
  "awaiting_clarification",
  "awaiting_approval",
  "creating_draft",
  "completed",
  "not_invoice",
  "cancelled",
  "operator_required",
  "failed",
] as const;
export type InvoiceWorkflowState = (typeof INVOICE_WORKFLOW_STATES)[number];

export const INVOICE_WORKFLOW_NEXT_ACTIONS = [
  "wait",
  "clarify",
  "approve_or_reject",
  "draft_in_progress",
  "none",
  "operator",
] as const;
export type InvoiceWorkflowNextAction =
  (typeof INVOICE_WORKFLOW_NEXT_ACTIONS)[number];

export interface InvoiceWorkflowInput {
  runId: RunId;
  snapshotId: SnapshotId;
  inputRevisionId: InputRevisionId;
  idleTimeoutMs: number;
}

export interface InvoiceClarificationSignal {
  commandId: CommandId;
  snapshotId: SnapshotId;
  inputRevisionId: InputRevisionId;
}

export interface InvoiceApprovalSignal {
  commandId: CommandId;
  approvalId: ApprovalId;
  provider: PaymentDraftProvider;
}

export interface InvoiceCommandSignal {
  commandId: CommandId;
}

export interface InvoiceWorkflowStatus {
  runId: RunId;
  state: InvoiceWorkflowState;
  snapshotId: SnapshotId;
  inputRevisionId: InputRevisionId;
  nextAction: InvoiceWorkflowNextAction;
}

export interface InvoiceRevisionReference {
  runId: RunId;
  snapshotId: SnapshotId;
  inputRevisionId: InputRevisionId;
}

export type InvoiceAnalysisActivityResult =
  | {
      status: "needs_clarification";
      deliveryId: DeliveryId;
    }
  | {
      status: "analysis_complete";
      deliveryId: DeliveryId;
    }
  | {
      status: "not_invoice";
      deliveryId: DeliveryId;
    };

export type ApprovalValidationActivityResult =
  | { status: "valid" }
  | {
      status: "rejected";
      deliveryId?: DeliveryId;
    };

export type PaymentDraftActivityResult =
  | {
      status: "draft_created";
      deliveryId: DeliveryId;
    }
  | {
      status: "needs_clarification";
      snapshotId: SnapshotId;
      inputRevisionId: InputRevisionId;
      deliveryId: DeliveryId;
      resumeAfterClarification: "analysis" | "draft";
    }
  | {
      status: "operator_required";
      deliveryId?: DeliveryId;
    };

export type DraftOperatorReason =
  | "auth"
  | "idempotency"
  | "in_progress"
  | "invalid_output"
  | "provider"
  | "unknown_outcome"
  | "unsupported_data"
  | "verification";

type InvoiceDeliveryActivityResult =
  | { status: "delivered" }
  | { status: "operator_required" };

interface PrepareInvoiceReviewActivityResult {
  deliveryId: DeliveryId;
}

interface FinalizeInvoiceRunActivityResult {
  deliveryId?: DeliveryId;
}

export interface InvoiceWorkflowActivities {
  recordInvoiceRunState(input: InvoiceWorkflowStatus): Promise<void>;
  analyzeInvoice(
    input: InvoiceRevisionReference,
  ): Promise<InvoiceAnalysisActivityResult>;
  prepareInvoiceReview(
    input: InvoiceRevisionReference,
  ): Promise<PrepareInvoiceReviewActivityResult>;
  validateInvoiceApproval(
    input: InvoiceRevisionReference & {
      commandId: CommandId;
      approvalId: ApprovalId;
      provider: PaymentDraftProvider;
    },
  ): Promise<ApprovalValidationActivityResult>;
  createPaymentDraft(
    input: InvoiceRevisionReference & {
      commandId: CommandId;
      approvalId: ApprovalId;
      provider: PaymentDraftProvider;
    },
  ): Promise<PaymentDraftActivityResult>;
  deliverInvoiceMessage(input: {
    runId: RunId;
    deliveryId: DeliveryId;
  }): Promise<InvoiceDeliveryActivityResult>;
  finalizeInvoiceRun(input: {
    runId: RunId;
    outcome: "cancelled" | "completed" | "not_invoice" | "operator_required" | "failed";
  }): Promise<FinalizeInvoiceRunActivityResult>;
}
