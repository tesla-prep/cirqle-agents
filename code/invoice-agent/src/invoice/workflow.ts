import {
  condition,
  defineQuery,
  defineSignal,
  proxyActivities,
  setHandler,
} from "@temporalio/workflow";

import type { CommandId, DeliveryId } from "./identifiers.js";
import {
  INVOICE_WORKFLOW_QUERY,
  INVOICE_WORKFLOW_SIGNALS,
  type InvoiceApprovalSignal,
  type InvoiceClarificationSignal,
  type InvoiceCommandSignal,
  type InvoiceRevisionReference,
  type InvoiceWorkflowActivities,
  type InvoiceWorkflowInput,
  type InvoiceWorkflowState,
  type InvoiceWorkflowStatus,
} from "./workflow-contracts.js";
import {
  initialInvoiceWorkflowState,
  nextInvoiceWorkflowAction,
  transitionInvoiceState,
} from "./state.js";

const clarificationSignal = defineSignal<[InvoiceClarificationSignal]>(
  INVOICE_WORKFLOW_SIGNALS.clarification,
);
const approvalSignal = defineSignal<[InvoiceApprovalSignal]>(
  INVOICE_WORKFLOW_SIGNALS.approval,
);
const rejectionSignal = defineSignal<[InvoiceCommandSignal]>(
  INVOICE_WORKFLOW_SIGNALS.rejection,
);
const cancellationSignal = defineSignal<[InvoiceCommandSignal]>(
  INVOICE_WORKFLOW_SIGNALS.cancellation,
);
const statusQuery = defineQuery<InvoiceWorkflowStatus>(INVOICE_WORKFLOW_QUERY);

const stateActivities = proxyActivities<
  Pick<
    InvoiceWorkflowActivities,
    | "prepareInvoiceReview"
    | "validateInvoiceApproval"
  >
>({
  startToCloseTimeout: "30 seconds",
  scheduleToCloseTimeout: "2 minutes",
  retry: {
    maximumAttempts: 3,
    initialInterval: "1 second",
    maximumInterval: "10 seconds",
    nonRetryableErrorTypes: [
      "invoice_api_auth",
      "invoice_api_contract",
      "invoice_api_invalid_input",
    ],
  },
});

const projectionActivities = proxyActivities<
  Pick<
    InvoiceWorkflowActivities,
    "recordInvoiceRunState" | "finalizeInvoiceRun"
  >
>({
  startToCloseTimeout: "30 seconds",
  retry: {
    initialInterval: "1 second",
    maximumInterval: "1 minute",
    nonRetryableErrorTypes: [
      "invoice_api_auth",
      "invoice_api_contract",
      "invoice_api_invalid_input",
    ],
  },
});

const { analyzeInvoice } = proxyActivities<
  Pick<InvoiceWorkflowActivities, "analyzeInvoice">
>({
  startToCloseTimeout: "4 minutes",
  scheduleToCloseTimeout: "12 minutes",
  retry: {
    maximumAttempts: 3,
    initialInterval: "2 seconds",
    maximumInterval: "30 seconds",
    nonRetryableErrorTypes: [
      "analysis_contract",
      "analysis_invalid_input",
      "invoice_api_auth",
      "invoice_api_contract",
    ],
  },
});

const { createPaymentDraft } = proxyActivities<
  Pick<InvoiceWorkflowActivities, "createPaymentDraft">
>({
  startToCloseTimeout: "2 minutes",
  scheduleToCloseTimeout: "8 minutes",
  retry: {
    maximumAttempts: 3,
    initialInterval: "2 seconds",
    maximumInterval: "20 seconds",
    nonRetryableErrorTypes: [
      "approval_invalid",
      "draft_contract",
      "draft_unknown_outcome",
      "invoice_api_auth",
      "invoice_api_contract",
    ],
  },
});

const { deliverInvoiceMessage } = proxyActivities<
  Pick<InvoiceWorkflowActivities, "deliverInvoiceMessage">
>({
  startToCloseTimeout: "30 seconds",
  scheduleToCloseTimeout: "2 minutes",
  retry: {
    maximumAttempts: 3,
    initialInterval: "1 second",
    maximumInterval: "10 seconds",
    nonRetryableErrorTypes: [
      "delivery_contract",
      "delivery_ambiguous",
      "invoice_api_auth",
    ],
  },
});

export async function invoiceWorkflow(
  input: InvoiceWorkflowInput,
): Promise<InvoiceWorkflowStatus> {
  let state: InvoiceWorkflowState = initialInvoiceWorkflowState();
  let snapshotId = input.snapshotId;
  let inputRevisionId = input.inputRevisionId;
  let pendingClarification: InvoiceClarificationSignal | undefined;
  let pendingApproval: InvoiceApprovalSignal | undefined;
  let cancellationRequested = false;
  let resumeAfterClarification: "analysis" | "draft" = "analysis";
  let draftApprovalId: InvoiceApprovalSignal["approvalId"] | undefined;
  let draftCommandId: InvoiceApprovalSignal["commandId"] | undefined;
  let draftProvider: InvoiceApprovalSignal["provider"] | undefined;
  const processedCommandIds = new Set<CommandId>();

  const currentStatus = (): InvoiceWorkflowStatus => ({
    runId: input.runId,
    state,
    snapshotId,
    inputRevisionId,
    nextAction: nextInvoiceWorkflowAction(state),
  });

  const acceptCommand = (commandId: CommandId): boolean => {
    if (processedCommandIds.has(commandId)) {
      return false;
    }
    processedCommandIds.add(commandId);
    return true;
  };

  setHandler(statusQuery, currentStatus);
  setHandler(clarificationSignal, (command) => {
    if (state === "awaiting_clarification" && acceptCommand(command.commandId)) {
      pendingClarification = command;
    }
  });
  setHandler(approvalSignal, (command) => {
    const providerValid = command.provider === "revolut" ||
      command.provider === "mercury" || command.provider === "wise";
    if (
      providerValid &&
      state === "awaiting_approval" &&
      acceptCommand(command.commandId)
    ) {
      pendingApproval = command;
    }
  });
  const requestCancellation = (command: InvoiceCommandSignal): void => {
    if (
      state !== "creating_draft" &&
      state !== "completed" &&
      state !== "not_invoice" &&
      state !== "cancelled" &&
      state !== "operator_required" &&
      state !== "failed" &&
      acceptCommand(command.commandId)
    ) {
      cancellationRequested = true;
    }
  };
  setHandler(rejectionSignal, requestCancellation);
  setHandler(cancellationSignal, requestCancellation);

  const revision = (): InvoiceRevisionReference => ({
    runId: input.runId,
    snapshotId,
    inputRevisionId,
  });

  const moveTo = async (next: InvoiceWorkflowState): Promise<void> => {
    state = transitionInvoiceState(state, next);
    await projectionActivities.recordInvoiceRunState(currentStatus());
  };

  const moveToOperatorRequired = async (): Promise<InvoiceWorkflowStatus> => {
    await moveTo("operator_required");
    await projectionActivities.finalizeInvoiceRun({
      runId: input.runId,
      outcome: "operator_required",
    });
    return currentStatus();
  };

  const deliver = async (deliveryId: DeliveryId): Promise<boolean> => {
    try {
      const delivery = await deliverInvoiceMessage({
        runId: input.runId,
        deliveryId,
      });
      if (delivery.status === "delivered") {
        return true;
      }
    } catch {
      // A delivery failure after bounded retries is not safe to resend blindly.
    }
    if (state !== "operator_required") {
      await moveToOperatorRequired();
    }
    return false;
  };

  const finish = async (
    outcome: "cancelled" | "completed" | "not_invoice" | "failed",
    deliveryId?: DeliveryId,
  ): Promise<InvoiceWorkflowStatus> => {
    const finalized = await projectionActivities.finalizeInvoiceRun({
      runId: input.runId,
      outcome,
    });
    const messageDeliveryId = deliveryId ?? finalized.deliveryId;
    if (messageDeliveryId && !(await deliver(messageDeliveryId))) {
      return currentStatus();
    }
    await moveTo(outcome);
    return currentStatus();
  };

  const attemptDraft = async (
    commandId: InvoiceApprovalSignal["commandId"],
    approvalId: InvoiceApprovalSignal["approvalId"],
    provider: InvoiceApprovalSignal["provider"],
  ): Promise<InvoiceWorkflowStatus | undefined> => {
    await moveTo("creating_draft");
    const draft = await createPaymentDraft({
      ...revision(),
      commandId,
      approvalId,
      provider,
    });
    if (draft.status === "draft_created") {
      return await finish("completed", draft.deliveryId);
    }
    if (draft.status === "operator_required") {
      if (draft.deliveryId && !(await deliver(draft.deliveryId))) {
        return currentStatus();
      }
      return await moveToOperatorRequired();
    }

    snapshotId = draft.snapshotId;
    inputRevisionId = draft.inputRevisionId;
    resumeAfterClarification = draft.resumeAfterClarification;
    draftApprovalId = draft.resumeAfterClarification === "draft"
      ? approvalId
      : undefined;
    draftCommandId = draft.resumeAfterClarification === "draft"
      ? commandId
      : undefined;
    draftProvider = draft.resumeAfterClarification === "draft"
      ? provider
      : undefined;
    await moveTo("awaiting_clarification");
    if (!(await deliver(draft.deliveryId))) {
      return currentStatus();
    }
    return undefined;
  };

  try {
    await moveTo("analyzing");

    while (true) {
      if (cancellationRequested && state !== "creating_draft") {
        return await finish("cancelled");
      }

      if (state === "analyzing") {
        const analysis = await analyzeInvoice(revision());
        if (cancellationRequested) {
          return await finish("cancelled");
        }

        if (analysis.status === "needs_clarification") {
          resumeAfterClarification = "analysis";
          await moveTo("awaiting_clarification");
          if (!(await deliver(analysis.deliveryId))) {
            return currentStatus();
          }
          continue;
        }

        if (analysis.status === "not_invoice") {
          return await finish("not_invoice", analysis.deliveryId);
        }

        await moveTo("awaiting_approval");
        if (!(await deliver(analysis.deliveryId))) {
          return currentStatus();
        }
        continue;
      }

      if (state === "awaiting_clarification") {
        const received = await condition(
          () => pendingClarification !== undefined || cancellationRequested,
          input.idleTimeoutMs,
        );
        if (!received || cancellationRequested) {
          return await finish("cancelled");
        }

        const clarification = pendingClarification;
        pendingClarification = undefined;
        if (!clarification) {
          continue;
        }
        snapshotId = clarification.snapshotId;
        inputRevisionId = clarification.inputRevisionId;

        if (resumeAfterClarification === "analysis") {
          await moveTo("analyzing");
          continue;
        }

        const approvalId = draftApprovalId;
        const commandId = draftCommandId;
        const provider = draftProvider;
        draftApprovalId = undefined;
        draftCommandId = undefined;
        draftProvider = undefined;
        if (!commandId || !approvalId || !provider) {
          throw new Error("Draft clarification has no approval reference.");
        }
        const draftStatus = await attemptDraft(commandId, approvalId, provider);
        if (draftStatus) {
          return draftStatus;
        }
        continue;
      }

      if (state === "awaiting_approval") {
        const received = await condition(
          () => pendingApproval !== undefined || cancellationRequested,
          input.idleTimeoutMs,
        );
        if (!received || cancellationRequested) {
          return await finish("cancelled");
        }

        const approval = pendingApproval;
        pendingApproval = undefined;
        if (!approval) {
          continue;
        }
        const validation = await stateActivities.validateInvoiceApproval({
          ...revision(),
          commandId: approval.commandId,
          approvalId: approval.approvalId,
          provider: approval.provider,
        });
        if (validation.status === "rejected") {
          if (
            validation.deliveryId &&
            !(await deliver(validation.deliveryId))
          ) {
            return currentStatus();
          }
          continue;
        }

        const draftStatus = await attemptDraft(
          approval.commandId,
          approval.approvalId,
          approval.provider,
        );
        if (draftStatus) {
          return draftStatus;
        }
        continue;
      }

      return currentStatus();
    }
  } catch {
    if (
      state !== "completed" &&
      state !== "not_invoice" &&
      state !== "cancelled" &&
      state !== "operator_required" &&
      state !== "failed"
    ) {
      return await finish("failed");
    }
    return currentStatus();
  }
}
