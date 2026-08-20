import {
  allHandlersFinished,
  ApplicationFailure,
  condition,
  defineSignal,
  defineUpdate,
  log,
  patched,
  proxyActivities,
  setHandler,
} from "@temporalio/workflow";

import {
  STRIPE_AGENT_DELIVERY_READY_SIGNAL,
  STRIPE_AGENT_TURN_UPDATE,
  type StripeAgentMcpConversationInput,
  type StripeAgentConversationTurn,
  type StripeAgentRunResult,
  type StripePaymentLinksActivities,
  type StripePaymentLinksTurnInput,
  type StripePaymentLinksWorkflowInput,
} from "./contracts.js";

const DELIVERY_READY_FALLBACK_TIMEOUT = "30 seconds";
const EXTENDED_MODEL_RUN_PATCH = "stripe-agent-extended-model-run-v2";

const { processStripeAgentTurn: processStripeAgentTurnLegacy } = proxyActivities<
  Pick<StripePaymentLinksActivities, "processStripeAgentTurn">
>({
  startToCloseTimeout: "4 minutes",
  scheduleToCloseTimeout: "5 minutes",
  retry: { maximumAttempts: 1 },
});

const { processStripeAgentTurn: processStripeAgentTurnExtended } = proxyActivities<
  Pick<StripePaymentLinksActivities, "processStripeAgentTurn">
>({
  startToCloseTimeout: "10 minutes",
  scheduleToCloseTimeout: "11 minutes",
  retry: { maximumAttempts: 1 },
});

const { processStripeAgentMcpTurn } = proxyActivities<
  Pick<StripePaymentLinksActivities, "processStripeAgentMcpTurn">
>({
  startToCloseTimeout: "10 minutes",
  scheduleToCloseTimeout: "11 minutes",
  retry: { maximumAttempts: 1 },
});

const { deliverStripeAgentResult } = proxyActivities<
  Pick<StripePaymentLinksActivities, "deliverStripeAgentResult">
>({
  startToCloseTimeout: "1 minute",
  scheduleToCloseTimeout: "7 days",
  retry: {
    initialInterval: "2 seconds",
    maximumInterval: "5 minutes",
  },
});

const stripeAgentTurnUpdate = defineUpdate<
  StripeAgentRunResult,
  [StripePaymentLinksTurnInput]
>(STRIPE_AGENT_TURN_UPDATE);
const stripeAgentDeliveryReadySignal = defineSignal<[number]>(
  STRIPE_AGENT_DELIVERY_READY_SIGNAL,
);

function deliveryIdFor(turn: StripePaymentLinksTurnInput): string {
  return `telegram:${turn.chatId}:${turn.messageId}:stripe-agent`;
}

export async function stripeAgentMcpConversationWorkflow(
  input: StripeAgentMcpConversationInput,
): Promise<StripeAgentRunResult> {
  return await processStripeAgentMcpTurn({
    currentMessage: input.question,
    conversation: input.conversation,
  });
}

export async function stripeAgentTelegramWorkflow(
  input: StripePaymentLinksWorkflowInput,
): Promise<void> {
  const processStripeAgentTurn = patched(EXTENDED_MODEL_RUN_PATCH)
    ? processStripeAgentTurnExtended
    : processStripeAgentTurnLegacy;
  let turns: StripeAgentConversationTurn[] = [];
  let acceptedTurns = 0;
  let turnBarrier: Promise<void> = Promise.resolve();
  const deliveryReadyMessageIds = new Set<number>();
  const pendingDeliveryMessageIds = new Set<number>();
  const pendingDeliveries = new Set<Promise<void>>();

  setHandler(stripeAgentDeliveryReadySignal, messageId => {
    if (pendingDeliveryMessageIds.has(messageId)) {
      deliveryReadyMessageIds.add(messageId);
    }
  });

  const scheduleDelivery = (
    turn: StripePaymentLinksTurnInput,
    result: StripeAgentRunResult,
    releaseTurn: () => void,
  ): void => {
    pendingDeliveryMessageIds.add(turn.messageId);
    const pendingDelivery = (async () => {
      await condition(
        () => deliveryReadyMessageIds.has(turn.messageId),
        DELIVERY_READY_FALLBACK_TIMEOUT,
      );
      const delivery = await deliverStripeAgentResult({
        deliveryId: deliveryIdFor(turn),
        chatId: turn.chatId,
        replyToMessageId: turn.messageId,
        result,
      });
      if (delivery.status !== "delivered") {
        log.error("stripe_agent_delivery_requires_operator", {
          deliveryId: deliveryIdFor(turn),
          status: delivery.status,
        });
      }
    })()
      .catch(() => {
        log.error("stripe_agent_delivery_failed", {
          deliveryId: deliveryIdFor(turn),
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

  setHandler(
    stripeAgentTurnUpdate,
    async turn => {
      acceptedTurns += 1;
      const precedingTurn = turnBarrier;
      let releaseTurn = (): void => undefined;
      turnBarrier = new Promise<void>(resolve => {
        releaseTurn = resolve;
      });
      await precedingTurn;
      let deliveryScheduled = false;
      try {
        const result = await processStripeAgentTurn({
          ...turn,
          conversation: turns,
        });
        turns = [
          ...turns,
          { role: "user", text: turn.text },
          { role: "assistant", text: result.message },
        ];
        scheduleDelivery(turn, result, releaseTurn);
        deliveryScheduled = true;
        return result;
      } finally {
        if (!deliveryScheduled) releaseTurn();
      }
    },
    {
      validator: turn => {
        if (
          turn.chatId !== input.chatId ||
          !Number.isSafeInteger(turn.messageId) ||
          turn.messageId <= 0 ||
          !Number.isSafeInteger(turn.senderUserId) ||
          turn.senderUserId <= 0 ||
          turn.text.trim().length === 0
        ) {
          throw ApplicationFailure.nonRetryable(
            "Stripe Agent Telegram turn is invalid.",
            "stripe_agent_turn_rejected",
          );
        }
      },
    },
  );

  while (true) {
    const observedAcceptedTurns = acceptedTurns;
    const turnAccepted = await condition(
      () => acceptedTurns !== observedAcceptedTurns,
      input.idleTimeoutMs,
    );
    if (turnAccepted) continue;
    await condition(allHandlersFinished);
    await condition(() => pendingDeliveries.size === 0);
    if (acceptedTurns !== observedAcceptedTurns) continue;
    return;
  }
}
