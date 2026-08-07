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
  type InvoiceClarificationSignal,
  type InvoiceCommandSignal,
  type InvoiceProviderSignal,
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
const providerSignal = defineSignal<[InvoiceProviderSignal]>(
  INVOICE_WORKFLOW_SIGNALS.provider,
);
const rejectionSignal = defineSignal<[InvoiceCommandSignal]>(
  INVOICE_WORKFLOW_SIGNALS.rejection,
);
const cancellationSignal = defineSignal<[InvoiceCommandSignal]>(
  INVOICE_WORKFLOW_SIGNALS.cancellation,
);
const statusQuery = defineQuery<InvoiceWorkflowStatus>(INVOICE_WORKFLOW_QUERY);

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
  let pendingProvider: InvoiceProviderSignal | undefined;
  let selectedProvider = input.draftProvider;
  let cancellationRequested = false;
  let resumeAfterClarification: "analysis" | "draft" = "analysis";
  let workedMs = 0;
  const processedCommandIds = new Set<CommandId>();

  // Only the Activities that make the agent work count toward reported time.
  // Wall clock would fold in the idle waits for clarification and provider
  // choice, which can span days and say nothing about the agent.
  const timed = async <T>(operation: () => Promise<T>): Promise<T> => {
    const startedAt = Date.now();
    try {
      return await operation();
    } finally {
      workedMs += Date.now() - startedAt;
    }
  };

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
  setHandler(providerSignal, (command) => {
    const providerValid = command.provider === "revolut" ||
      command.provider === "mercury" || command.provider === "wise";
    if (
      providerValid &&
      state === "awaiting_provider" &&
      acceptCommand(command.commandId)
    ) {
      pendingProvider = command;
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
  // /reject is gone from the ingress, but a run started before that change can
  // still carry an invoiceRejection in its history and replays for up to the
  // idle timeout. The handler stays so those replays keep resolving the same
  // way; nothing sends this signal any more.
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
        workedMs,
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

  const attemptDraft = async (): Promise<InvoiceWorkflowStatus | undefined> => {
    const provider = selectedProvider;
    if (!provider) {
      throw new Error("Payment draft provider is not selected.");
    }
    await moveTo("creating_draft");
    const draft = await timed(async () =>
      await createPaymentDraft({ ...revision(), provider }),
    );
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
        const analysis = await timed(async () => await analyzeInvoice(revision()));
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

        if (!selectedProvider) {
          await moveTo("awaiting_provider");
          if (!(await deliver(analysis.deliveryId))) {
            return currentStatus();
          }
          continue;
        }
        if (!(await deliver(analysis.deliveryId))) return currentStatus();
        if (cancellationRequested) return await finish("cancelled");
        const draftStatus = await attemptDraft();
        if (draftStatus) return draftStatus;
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

        const draftStatus = await attemptDraft();
        if (draftStatus) {
          return draftStatus;
        }
        continue;
      }

      if (state === "awaiting_provider") {
        const received = await condition(
          () => pendingProvider !== undefined || cancellationRequested,
          input.idleTimeoutMs,
        );
        if (!received || cancellationRequested) {
          return await finish("cancelled");
        }
        const selection = pendingProvider;
        pendingProvider = undefined;
        if (!selection) continue;
        snapshotId = selection.snapshotId;
        inputRevisionId = selection.inputRevisionId;
        selectedProvider = selection.provider;
        const draftStatus = await attemptDraft();
        if (draftStatus) return draftStatus;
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
