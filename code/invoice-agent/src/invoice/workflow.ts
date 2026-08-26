import {
  allHandlersFinished,
  ApplicationFailure,
  condition,
  defineSignal,
  defineUpdate,
  log,
  proxyActivities,
  setHandler,
} from "@temporalio/workflow";

import type { DeliveryId } from "./identifiers.js";
import {
  INVOICE_CANCELLATION_SIGNAL,
  INVOICE_DELIVERY_READY_SIGNAL,
  INVOICE_TURN_UPDATE,
  type InvoiceConversationTurn,
  type InvoiceOutcome,
  type InvoiceTurnInput,
  type InvoiceTurnResult,
  type InvoiceWorkflowActivities,
  type InvoiceWorkflowInput,
  type TelegramInvoiceTurnInput,
} from "./workflow-contracts.js";

const DELIVERY_READY_FALLBACK_TIMEOUT = "30 seconds";
const MAX_CONVERSATION_TURNS = 24;
const MAX_CONVERSATION_CHARACTERS = 60_000;

const { processInvoiceTurn } = proxyActivities<
  Pick<InvoiceWorkflowActivities, "processInvoiceTurn">
>({
  startToCloseTimeout: "10 minutes",
  scheduleToCloseTimeout: "11 minutes",
  retry: { maximumAttempts: 1 },
});

const { deliverInvoiceConversationMessage } = proxyActivities<
  Pick<InvoiceWorkflowActivities, "deliverInvoiceConversationMessage">
>({
  startToCloseTimeout: "1 minute",
  scheduleToCloseTimeout: "2 minutes",
  retry: { maximumAttempts: 1 },
});

const projectionActivities = proxyActivities<
  Pick<
    InvoiceWorkflowActivities,
    "recordInvoiceRunState" | "finalizeInvoiceRun" | "deliverInvoiceMessage"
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
      "delivery_ambiguous",
    ],
  },
});

const turnUpdate = defineUpdate<InvoiceTurnResult, [InvoiceTurnInput]>(
  INVOICE_TURN_UPDATE,
);
const deliveryReadySignal = defineSignal<[number]>(
  INVOICE_DELIVERY_READY_SIGNAL,
);
const cancellationSignal = defineSignal(INVOICE_CANCELLATION_SIGNAL);

function boundedConversation(
  turns: InvoiceConversationTurn[],
): InvoiceConversationTurn[] {
  const kept: InvoiceConversationTurn[] = [];
  let characters = 0;
  for (const turn of turns.slice(-MAX_CONVERSATION_TURNS).reverse()) {
    if (
      kept.length > 0 &&
      characters + turn.text.length > MAX_CONVERSATION_CHARACTERS
    ) {
      break;
    }
    kept.push(turn);
    characters += turn.text.length;
  }
  return kept.reverse();
}

export async function invoiceWorkflow(input: InvoiceWorkflowInput): Promise<void> {
  let turns: InvoiceConversationTurn[] = [];
  let acceptedTurns = 0;
  let cancellationRequested = false;
  let terminalOutcome: Exclude<InvoiceOutcome, "active"> | undefined;
  let turnBarrier: Promise<void> = Promise.resolve();
  const deliveryReadyMessageIds = new Set<number>();
  const pendingDeliveryMessageIds = new Set<number>();
  const pendingDeliveries = new Set<Promise<void>>();

  setHandler(deliveryReadySignal, (messageId) => {
    if (pendingDeliveryMessageIds.has(messageId)) {
      deliveryReadyMessageIds.add(messageId);
    }
  });
  setHandler(cancellationSignal, () => {
    cancellationRequested = true;
  });

  const startup = projectionActivities.recordInvoiceRunState({
    runId: input.runId,
    state: "analyzing",
    snapshotId: input.snapshotId,
    inputRevisionId: input.inputRevisionId,
  });

  const deliverTerminal = async (
    turn: TelegramInvoiceTurnInput,
    result: InvoiceTurnResult,
  ): Promise<void> => {
    const outcome = result.outcome as Exclude<InvoiceOutcome, "active">;
    const finalized = await projectionActivities.finalizeInvoiceRun({
      runId: input.runId,
      outcome,
    });
    const deliveryId: DeliveryId | undefined =
      result.deliveryId ?? finalized.deliveryId;
    let deliveryRequiresOperator = false;
    if (deliveryId) {
      try {
        const delivery = await projectionActivities.deliverInvoiceMessage({
          runId: input.runId,
          deliveryId,
          workedMs: result.workedMs,
        });
        deliveryRequiresOperator = delivery.status !== "delivered";
      } catch {
        deliveryRequiresOperator = true;
      }
    } else {
      try {
        await deliverInvoiceConversationMessage({
          chatId: turn.chatId,
          result,
        });
      } catch {
        deliveryRequiresOperator = true;
      }
    }
    const state = deliveryRequiresOperator ? "operator_required" : outcome;
    await projectionActivities.recordInvoiceRunState({
      runId: input.runId,
      state,
      snapshotId: input.snapshotId,
      inputRevisionId: input.inputRevisionId,
    });
  };

  const scheduleDelivery = (
    turn: TelegramInvoiceTurnInput,
    result: InvoiceTurnResult,
    releaseTurn: () => void,
  ): void => {
    pendingDeliveryMessageIds.add(turn.messageId);
    const pendingDelivery = (async () => {
      await condition(
        () => deliveryReadyMessageIds.has(turn.messageId),
        DELIVERY_READY_FALLBACK_TIMEOUT,
      );
      if (result.outcome === "active") {
        await deliverInvoiceConversationMessage({
          chatId: turn.chatId,
          result,
        });
      } else {
        await deliverTerminal(turn, result);
      }
    })()
      .catch(() => {
        log.error("invoice_delivery_failed", {
          runId: input.runId,
          messageId: turn.messageId,
        });
      })
      .finally(() => {
        deliveryReadyMessageIds.delete(turn.messageId);
        pendingDeliveryMessageIds.delete(turn.messageId);
        pendingDeliveries.delete(pendingDelivery);
        releaseTurn();
      });
    pendingDeliveries.add(pendingDelivery);
  };

  const finalizeMcpTerminal = async (
    result: InvoiceTurnResult,
  ): Promise<void> => {
    const outcome = result.outcome as Exclude<InvoiceOutcome, "active">;
    await projectionActivities.finalizeInvoiceRun({
      runId: input.runId,
      outcome,
    });
    await projectionActivities.recordInvoiceRunState({
      runId: input.runId,
      state: outcome,
      snapshotId: input.snapshotId,
      inputRevisionId: input.inputRevisionId,
    });
  };

  setHandler(
    turnUpdate,
    async (turn) => {
      acceptedTurns += 1;
      const precedingTurn = turnBarrier;
      let releaseTurn = (): void => undefined;
      turnBarrier = new Promise<void>((resolve) => {
        releaseTurn = resolve;
      });
      await precedingTurn;
      await startup;
      let releaseDeferred = false;
      try {
        if (terminalOutcome || cancellationRequested) {
          throw ApplicationFailure.nonRetryable(
            "Invoice conversation is already closing.",
            "invoice_conversation_closed",
          );
        }
        const result = await processInvoiceTurn({
          runId: input.runId,
          snapshotId: input.snapshotId,
          inputRevisionId: input.inputRevisionId,
          text: turn.text,
          conversation:
            turn.channel === "mcp"
              ? boundedConversation(turn.conversation)
              : turns,
        });
        if (result.outcome !== "active") terminalOutcome = result.outcome;
        if (turn.channel === "telegram") {
          turns = boundedConversation([
            ...turns,
            { role: "user", text: turn.text },
            { role: "assistant", text: result.message },
          ]);
          scheduleDelivery(turn, result, releaseTurn);
          releaseDeferred = true;
        } else if (result.outcome !== "active") {
          await finalizeMcpTerminal(result);
        }
        return result;
      } finally {
        if (!releaseDeferred) releaseTurn();
      }
    },
    {
      validator: (turn) => {
        if (
          turn.channel !== input.channel ||
          turn.text.trim().length === 0 ||
          turn.text.length > 100_000
        ) {
          throw ApplicationFailure.nonRetryable(
            "Invoice conversation turn is invalid.",
            "invoice_conversation_turn_rejected",
          );
        }
        if (
          (turn.channel === "telegram" &&
            (input.channel !== "telegram" ||
              turn.chatId !== input.chatId ||
              !Number.isSafeInteger(turn.messageId) ||
              turn.messageId <= 0 ||
              !Number.isSafeInteger(turn.senderUserId) ||
              turn.senderUserId <= 0)) ||
          (turn.channel === "mcp" &&
            (input.channel !== "mcp" ||
              turn.actorId !== input.actorId ||
              turn.requestId.trim().length === 0 ||
              turn.requestId.length > 200 ||
              turn.conversation.length > 20))
        ) {
          throw ApplicationFailure.nonRetryable(
            "Invoice conversation owner is invalid.",
            "invoice_conversation_turn_rejected",
          );
        }
      },
    },
  );

  while (!terminalOutcome && !cancellationRequested) {
    const observedAcceptedTurns = acceptedTurns;
    const changed = await condition(
      () =>
        acceptedTurns !== observedAcceptedTurns ||
        terminalOutcome !== undefined ||
        cancellationRequested,
      input.idleTimeoutMs,
    );
    if (!changed) cancellationRequested = true;
  }

  await condition(allHandlersFinished);
  await condition(() => pendingDeliveries.size === 0);
  if (cancellationRequested && !terminalOutcome) {
    const finalized = await projectionActivities.finalizeInvoiceRun({
      runId: input.runId,
      outcome: "cancelled",
    });
    let deliveryRequiresOperator = false;
    if (input.channel === "telegram" && finalized.deliveryId) {
      try {
        const delivery = await projectionActivities.deliverInvoiceMessage({
          runId: input.runId,
          deliveryId: finalized.deliveryId,
          workedMs: 0,
        });
        deliveryRequiresOperator = delivery.status !== "delivered";
      } catch {
        deliveryRequiresOperator = true;
      }
    }
    await projectionActivities.recordInvoiceRunState({
      runId: input.runId,
      state: deliveryRequiresOperator ? "operator_required" : "cancelled",
      snapshotId: input.snapshotId,
      inputRevisionId: input.inputRevisionId,
    });
  }
}
