import type {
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
  provider: "invoiceProviderSelected",
  rejection: "invoiceRejection",
  cancellation: "invoiceCancellation",
} as const;

export const INVOICE_WORKFLOW_STATES = [
  "queued",
  "analyzing",
  "awaiting_clarification",
  "awaiting_provider",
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
  "choose_provider",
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
  draftProvider?: PaymentDraftProvider;
  idleTimeoutMs: number;
}

export interface InvoiceClarificationSignal {
  commandId: CommandId;
  snapshotId: SnapshotId;
  inputRevisionId: InputRevisionId;
}

export interface InvoiceCommandSignal {
  commandId: CommandId;
}

export interface InvoiceProviderSignal extends InvoiceClarificationSignal {
  provider: PaymentDraftProvider;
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

interface FinalizeInvoiceRunActivityResult {
  deliveryId?: DeliveryId;
}

export interface InvoiceWorkflowActivities {
  recordInvoiceRunState(input: InvoiceWorkflowStatus): Promise<void>;
  analyzeInvoice(
    input: InvoiceRevisionReference,
  ): Promise<InvoiceAnalysisActivityResult>;
  createPaymentDraft(
    input: InvoiceRevisionReference & {
      provider: PaymentDraftProvider;
    },
  ): Promise<PaymentDraftActivityResult>;
  deliverInvoiceMessage(input: {
    runId: RunId;
    deliveryId: DeliveryId;
    workedMs: number;
  }): Promise<InvoiceDeliveryActivityResult>;
  finalizeInvoiceRun(input: {
    runId: RunId;
    outcome: "cancelled" | "completed" | "not_invoice" | "operator_required" | "failed";
  }): Promise<FinalizeInvoiceRunActivityResult>;
}
