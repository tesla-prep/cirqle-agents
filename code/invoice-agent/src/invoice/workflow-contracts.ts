import type { DeliveryId, InputRevisionId, RunId, SnapshotId } from "./identifiers.js";
import type { InvoiceSourceIdentity } from "./source-identity.js";

export const INVOICE_WORKFLOW_NAME = "invoiceWorkflow";
export const INVOICE_TURN_UPDATE = "processInvoiceTurn";
export const INVOICE_DELIVERY_READY_SIGNAL = "invoiceDeliveryReady";
export const INVOICE_CANCELLATION_SIGNAL = "invoiceCancellation";

export const INVOICE_WORKFLOW_STATES = [
  "queued",
  "analyzing",
  "creating_draft",
  "completed",
  "not_invoice",
  "cancelled",
  "operator_required",
  "failed",
] as const;
export type InvoiceWorkflowState = (typeof INVOICE_WORKFLOW_STATES)[number];

interface InvoiceConversationWorkflowInput {
  idleTimeoutMs: number;
}

export type InvoiceWorkflowInput = InvoiceConversationWorkflowInput &
  (
    | { channel: "telegram"; chatId: number }
    | { channel: "mcp"; actorId: string; requestId: string }
  );

export interface InvoiceRevisionReference {
  runId: RunId;
  snapshotId: SnapshotId;
  inputRevisionId: InputRevisionId;
}

export interface TelegramInvoiceTurnInput {
  channel: "telegram";
  updateId: number;
  chatId: number;
  messageId: number;
  senderUserId: number;
  sentAt: number;
  text: string;
  invoiceReference?: InvoiceRevisionReference;
}

export type InvoiceConversationTurn =
  | {
      role: "user";
      text: string;
      sourceIdentity?: InvoiceSourceIdentity;
    }
  | { role: "assistant"; text: string };

export interface McpInvoiceTurnInput {
  channel: "mcp";
  actorId: string;
  requestId: string;
  text: string;
  conversation: InvoiceConversationTurn[];
  invoiceReference?: InvoiceRevisionReference;
}

export type InvoiceTurnInput =
  | TelegramInvoiceTurnInput
  | McpInvoiceTurnInput;

export type InvoiceOutcome =
  | "active"
  | "completed"
  | "not_invoice"
  | "operator_required";

export interface InvoiceTurnResult {
  message: string;
  workedMs: number;
  outcome: InvoiceOutcome;
  deliveryId?: DeliveryId;
  invoiceReference?: InvoiceRevisionReference;
}

export interface InvoiceRunState extends InvoiceRevisionReference {
  state: InvoiceWorkflowState;
}

export type DraftOperatorReason =
  | "auth"
  | "idempotency"
  | "in_progress"
  | "invalid_output"
  | "provider"
  | "unknown_outcome"
  | "verification";

export type PaymentDraftActivityResult =
  | { status: "draft_created"; deliveryId: DeliveryId }
  | { status: "operator_required"; deliveryId?: DeliveryId };

type InvoiceDeliveryActivityResult =
  | { status: "delivered" }
  | { status: "operator_required" };

export interface InvoiceWorkflowActivities {
  processInvoiceTurn(
    input: {
      turn: InvoiceTurnInput;
      conversation: InvoiceConversationTurn[];
      invoiceReference?: InvoiceRevisionReference;
    },
  ): Promise<InvoiceTurnResult>;
  deliverInvoiceConversationMessage(input: {
    chatId: number;
    result: InvoiceTurnResult;
  }): Promise<void>;
  recordInvoiceRunState(input: InvoiceRunState): Promise<void>;
  deliverInvoiceMessage(input: {
    runId: RunId;
    deliveryId: DeliveryId;
    workedMs: number;
  }): Promise<InvoiceDeliveryActivityResult>;
  finalizeInvoiceRun(input: {
    runId: RunId;
    outcome:
      | "cancelled"
      | "completed"
      | "not_invoice"
      | "operator_required"
      | "failed";
  }): Promise<{ deliveryId?: DeliveryId }>;
}
