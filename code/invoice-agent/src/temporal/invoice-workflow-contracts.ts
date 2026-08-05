import type { InvoiceField } from "../invoice-domain.js";
import type {
  ApprovalId,
  CommandId,
  DeliveryId,
  InputRevisionId,
  ReceiptId,
  ResultId,
  RunId,
  SnapshotId,
} from "../durable-runs/identifiers.js";

export const INVOICE_WORKFLOW_NAME = "invoiceWorkflow";
export const INVOICE_WORKFLOW_QUERY = "getInvoiceWorkflowStatus";
export const INVOICE_WORKFLOW_SIGNALS = {
  clarification: "invoiceClarification",
  approval: "invoiceApproval",
  rejection: "invoiceRejection",
  cancellation: "invoiceCancellation",
} as const;

export type InvoiceWorkflowState =
  | "queued"
  | "analyzing"
  | "awaiting_clarification"
  | "awaiting_approval"
  | "creating_draft"
  | "completed"
  | "not_invoice"
  | "cancelled"
  | "operator_required"
  | "failed";

export type InvoiceWorkflowNextAction =
  | "wait"
  | "clarify"
  | "approve_or_reject"
  | "draft_in_progress"
  | "none"
  | "operator";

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
      resultId: ResultId;
      snapshotId: SnapshotId;
      inputRevisionId: InputRevisionId;
      missingFields: InvoiceField[];
      deliveryId: DeliveryId;
    }
  | {
      status: "analysis_complete";
      resultId: ResultId;
      snapshotId: SnapshotId;
      inputRevisionId: InputRevisionId;
      deliveryId: DeliveryId;
    }
  | {
      status: "not_invoice";
      resultId: ResultId;
      deliveryId: DeliveryId;
    };

export type ApprovalValidationActivityResult =
  | { status: "valid" }
  | {
      status: "rejected";
      reason: "stale" | "unauthorized" | "invalid";
      deliveryId?: DeliveryId;
    };

export type RevolutDraftActivityResult =
  | {
      status: "draft_created";
      receiptId: ReceiptId;
      deliveryId: DeliveryId;
    }
  | {
      status: "needs_clarification";
      resultId: ResultId;
      snapshotId: SnapshotId;
      inputRevisionId: InputRevisionId;
      deliveryId: DeliveryId;
      resumeAfterClarification: "analysis" | "approval";
    }
  | {
      status: "operator_required";
      reason:
        | "auth"
        | "idempotency"
        | "in_progress"
        | "invalid_output"
        | "provider"
        | "unknown_outcome"
        | "unsupported_data"
        | "verification";
      receiptId: ReceiptId;
      deliveryId?: DeliveryId;
    };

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
    input: InvoiceRevisionReference & { approvalId: ApprovalId },
  ): Promise<ApprovalValidationActivityResult>;
  createRevolutDraft(
    input: InvoiceRevisionReference & { approvalId: ApprovalId },
  ): Promise<RevolutDraftActivityResult>;
  deliverInvoiceMessage(input: {
    runId: RunId;
    deliveryId: DeliveryId;
  }): Promise<InvoiceDeliveryActivityResult>;
  finalizeInvoiceRun(input: {
    runId: RunId;
    outcome: "cancelled" | "completed" | "not_invoice" | "operator_required" | "failed";
  }): Promise<FinalizeInvoiceRunActivityResult>;
}
