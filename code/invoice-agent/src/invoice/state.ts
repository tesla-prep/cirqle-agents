import type {
  InvoiceWorkflowNextAction,
  InvoiceWorkflowState,
} from "./workflow-contracts.js";

const allowedTransitions: Readonly<
  Record<InvoiceWorkflowState, ReadonlySet<InvoiceWorkflowState>>
> = {
  queued: new Set(["analyzing", "cancelled", "failed"]),
  analyzing: new Set([
    "awaiting_clarification",
    "awaiting_provider",
    "creating_draft",
    "not_invoice",
    "cancelled",
    "operator_required",
    "failed",
  ]),
  awaiting_clarification: new Set([
    "analyzing",
    "creating_draft",
    "cancelled",
    "operator_required",
    "failed",
  ]),
  awaiting_provider: new Set([
    "creating_draft",
    "cancelled",
    "operator_required",
    "failed",
  ]),
  creating_draft: new Set([
    "awaiting_clarification",
    "completed",
    "operator_required",
    "failed",
  ]),
  completed: new Set(),
  not_invoice: new Set(),
  cancelled: new Set(),
  operator_required: new Set(),
  failed: new Set(),
};

export function transitionInvoiceState(
  current: InvoiceWorkflowState,
  next: InvoiceWorkflowState,
): InvoiceWorkflowState {
  if (!allowedTransitions[current].has(next)) {
    throw new Error(`Invalid invoice Workflow transition: ${current} -> ${next}.`);
  }
  return next;
}

export function initialInvoiceWorkflowState(): InvoiceWorkflowState {
  return "queued";
}

export function isInvoiceWorkflowCancellable(
  state: InvoiceWorkflowState,
): boolean {
  return (
    state === "queued" ||
    state === "analyzing" ||
    state === "awaiting_clarification" ||
    state === "awaiting_provider"
  );
}

export function nextInvoiceWorkflowAction(
  state: InvoiceWorkflowState,
): InvoiceWorkflowNextAction {
  switch (state) {
    case "queued":
    case "analyzing":
      return "wait";
    case "awaiting_clarification":
      return "clarify";
    case "awaiting_provider":
      return "choose_provider";
    case "creating_draft":
      return "draft_in_progress";
    case "operator_required":
    case "failed":
      return "operator";
    case "completed":
    case "not_invoice":
    case "cancelled":
      return "none";
  }
}
