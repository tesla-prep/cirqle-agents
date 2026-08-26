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
  type InvoiceRevisionReference,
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
const cancellationSignal = defineSignal<[InvoiceRevisionReference]>(
  INVOICE_CANCELLATION_SIGNAL,
);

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
  let completedTurns = 0;
  let activeReference: InvoiceRevisionReference | undefined;
  let cancellationReference: InvoiceRevisionReference | undefined;
  let turnBarrier: Promise<void> = Promise.resolve();
  const deliveryReadyMessageIds = new Set<number>();
  const pendingDeliveryMessageIds = new Set<number>();
  const pendingDeliveries = new Set<Promise<void>>();

  setHandler(deliveryReadySignal, (messageId) => {
    if (pendingDeliveryMessageIds.has(messageId)) {
      deliveryReadyMessageIds.add(messageId);
    }
  });
  setHandler(cancellationSignal, (reference) => {
    cancellationReference = reference;
  });

  const deliverTerminal = async (
    turn: TelegramInvoiceTurnInput,
    result: InvoiceTurnResult,
  ): Promise<void> => {
    const outcome = result.outcome as Exclude<InvoiceOutcome, "active">;
    const reference = result.invoiceReference;
    if (!reference) {
      throw ApplicationFailure.nonRetryable(
        "A terminal invoice result has no source reference.",
        "invoice_reference_missing",
      );
    }
    const finalized = await projectionActivities.finalizeInvoiceRun({
      runId: reference.runId,
      outcome,
    });
    const deliveryId: DeliveryId | undefined =
      result.deliveryId ?? finalized.deliveryId;
    let deliveryRequiresOperator = false;
    if (deliveryId) {
      try {
        const delivery = await projectionActivities.deliverInvoiceMessage({
          runId: reference.runId,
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
      ...reference,
      state,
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
        activeReference = undefined;
      }
    })()
      .catch(() => {
        log.error("invoice_delivery_failed", {
          runId: result.invoiceReference?.runId ?? "none",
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
    const reference = result.invoiceReference;
    if (!reference) {
      throw ApplicationFailure.nonRetryable(
        "A terminal invoice result has no source reference.",
        "invoice_reference_missing",
      );
    }
    await projectionActivities.finalizeInvoiceRun({
      runId: reference.runId,
      outcome,
    });
    await projectionActivities.recordInvoiceRunState({
      ...reference,
      state: outcome,
    });
  };

  setHandler(
    turnUpdate,
    async (turn) => {
      const precedingTurn = turnBarrier;
      let releaseTurn = (): void => undefined;
      turnBarrier = new Promise<void>((resolve) => {
        releaseTurn = resolve;
      });
      await precedingTurn;
      let releaseDeferred = false;
      try {
        if (cancellationReference) {
          throw ApplicationFailure.nonRetryable(
            "Invoice conversation is already closing.",
            "invoice_conversation_closed",
          );
        }
        const invoiceReference = turn.invoiceReference ?? activeReference;
        if (invoiceReference) activeReference = invoiceReference;
        const result = await processInvoiceTurn({
          turn,
          conversation:
            turn.channel === "mcp"
              ? boundedConversation(turn.conversation)
              : turns,
          ...(invoiceReference ? { invoiceReference } : {}),
        });
        if (result.outcome === "active") {
          activeReference = result.invoiceReference ?? activeReference;
        }
        if (turn.channel === "telegram") {
          turns = boundedConversation([
            ...turns,
            {
              role: "user",
              text: turn.text,
              sourceIdentity: {
                channel: "telegram",
                updateId: turn.updateId,
                messageId: turn.messageId,
                chatId: turn.chatId,
                actorId: turn.senderUserId,
                sentAt: turn.sentAt,
              },
            },
            { role: "assistant", text: result.message },
          ]);
          scheduleDelivery(turn, result, releaseTurn);
          releaseDeferred = true;
        } else if (result.outcome !== "active") {
          await finalizeMcpTerminal(result);
          activeReference = undefined;
        }
        return result;
      } finally {
        completedTurns += 1;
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
              !Number.isSafeInteger(turn.updateId) ||
              turn.updateId <= 0 ||
              !Number.isSafeInteger(turn.messageId) ||
              turn.messageId <= 0 ||
              !Number.isSafeInteger(turn.senderUserId) ||
              turn.senderUserId <= 0 ||
              !Number.isSafeInteger(turn.sentAt) ||
              turn.sentAt <= 0)) ||
          (turn.channel === "mcp" &&
            (input.channel !== "mcp" ||
              turn.actorId !== input.actorId ||
              turn.requestId !== input.requestId ||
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

  let idleExpired = false;
  while (!cancellationReference) {
    if (input.channel === "mcp" && completedTurns > 0) break;
    const observedCompletedTurns = completedTurns;
    const changed = await condition(
      () =>
        completedTurns !== observedCompletedTurns ||
        cancellationReference !== undefined,
      input.idleTimeoutMs,
    );
    if (!changed) {
      idleExpired = true;
      break;
    }
  }

  await condition(allHandlersFinished);
  await condition(() => pendingDeliveries.size === 0);
  const closingReference = cancellationReference ??
    (input.channel === "telegram" && idleExpired ? activeReference : undefined);
  if (closingReference) {
    const finalized = await projectionActivities.finalizeInvoiceRun({
      runId: closingReference.runId,
      outcome: "cancelled",
    });
    let deliveryRequiresOperator = false;
    if (input.channel === "telegram" && finalized.deliveryId) {
      try {
        const delivery = await projectionActivities.deliverInvoiceMessage({
          runId: closingReference.runId,
          deliveryId: finalized.deliveryId,
          workedMs: 0,
        });
        deliveryRequiresOperator = delivery.status !== "delivered";
      } catch {
        deliveryRequiresOperator = true;
      }
    }
    await projectionActivities.recordInvoiceRunState({
      ...closingReference,
      state: deliveryRequiresOperator ? "operator_required" : "cancelled",
    });
  }
}
