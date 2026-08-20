import {
  allHandlersFinished,
  ApplicationFailure,
  condition,
  defineUpdate,
  log,
  proxyActivities,
  setHandler,
} from "@temporalio/workflow";

import type { PaymentLinkCommand, PaymentLinkDraft } from "../domain.js";
import {
  STRIPE_PAYMENT_LINKS_TURN_UPDATE,
  type PaymentLinkTurnResult,
  type StripePaymentLinksActivities,
  type StripePaymentLinksTurnInput,
  type StripePaymentLinksWorkflowInput,
} from "./contracts.js";

const { interpretPaymentLinkRequest } = proxyActivities<
  Pick<StripePaymentLinksActivities, "interpretPaymentLinkRequest">
>({
  startToCloseTimeout: "2 minutes",
  scheduleToCloseTimeout: "3 minutes",
  retry: { maximumAttempts: 1 },
});

const { createStripePaymentLink } = proxyActivities<
  Pick<StripePaymentLinksActivities, "createStripePaymentLink">
>({
  startToCloseTimeout: "4 minutes",
  scheduleToCloseTimeout: "15 minutes",
  retry: {
    maximumAttempts: 3,
    initialInterval: "2 seconds",
    maximumInterval: "20 seconds",
  },
});

const { deliverPaymentLinkResult } = proxyActivities<
  Pick<StripePaymentLinksActivities, "deliverPaymentLinkResult">
>({
  startToCloseTimeout: "1 minute",
  scheduleToCloseTimeout: "7 days",
  retry: {
    initialInterval: "2 seconds",
    maximumInterval: "5 minutes",
  },
});

const paymentLinkTurnUpdate = defineUpdate<
  PaymentLinkTurnResult,
  [StripePaymentLinksTurnInput]
>(STRIPE_PAYMENT_LINKS_TURN_UPDATE);

function commandFor(
  chatId: number,
  draft: PaymentLinkDraft,
  details: PaymentLinkCommand["details"],
): PaymentLinkCommand {
  const operationId = `telegram:${chatId}:${draft.firstMessageId}`;
  return {
    operationId,
    idempotencyKey: `cirqle-payment-link:${chatId}:${draft.firstMessageId}`,
    details,
  };
}

async function executeCommand(command: PaymentLinkCommand): Promise<{
  result: PaymentLinkTurnResult;
}> {
  try {
    const outcome = await createStripePaymentLink(command);
    if (outcome.status === "created") {
      return {
        result: { status: "created", receipt: outcome.receipt },
      };
    }
    if (outcome.status === "unknown") {
      return {
        result: {
          status: "failed",
          reason: "operator_required",
          operationId: command.operationId,
        },
      };
    }
    return {
      result: {
        status: "failed",
        reason: outcome.reason,
        ...(outcome.reason === "operator_required"
          ? { operationId: command.operationId }
          : {}),
      },
    };
  } catch {
    return {
      result: { status: "failed", reason: "unavailable" },
    };
  }
}

function deliveryIdFor(
  turn: StripePaymentLinksTurnInput,
  result: PaymentLinkTurnResult,
): string {
  const outcome =
    result.status === "failed"
      ? `failed-${result.reason}`
      : result.status;
  return `telegram:${turn.chatId}:${turn.messageId}:${outcome}`;
}

async function deliverTurnResult(
  turn: StripePaymentLinksTurnInput,
  result: PaymentLinkTurnResult,
): Promise<void> {
  const delivery = await deliverPaymentLinkResult({
    deliveryId: deliveryIdFor(turn, result),
    chatId: turn.chatId,
    replyToMessageId: turn.messageId,
    result,
  });
  if (delivery.status !== "delivered") {
    log.error("stripe_payment_link_delivery_requires_operator", {
      deliveryId: deliveryIdFor(turn, result),
      status: delivery.status,
    });
  }
}

export async function stripePaymentLinksTelegramWorkflow(
  input: StripePaymentLinksWorkflowInput,
): Promise<void> {
  let draft: PaymentLinkDraft | undefined;
  let acceptedTurns = 0;
  let turnBarrier: Promise<void> = Promise.resolve();

  setHandler(
    paymentLinkTurnUpdate,
    async turn => {
      acceptedTurns += 1;
      const precedingTurn = turnBarrier;
      let releaseTurn = (): void => undefined;
      turnBarrier = new Promise<void>(resolve => {
        releaseTurn = resolve;
      });
      await precedingTurn;
      try {
        let result: PaymentLinkTurnResult;
        let resolution;
        try {
          resolution = await interpretPaymentLinkRequest({
            currentMessage: turn.text,
            messageId: turn.messageId,
            ...(draft ? { draft } : {}),
          });
        } catch {
          result = { status: "failed", reason: "unavailable" };
          await deliverTurnResult(turn, result);
          return result;
        }
        if (resolution.kind === "conversation") {
          result = { status: "conversation", message: resolution.message };
          await deliverTurnResult(turn, result);
          return result;
        }
        draft = resolution.draft;
        if (resolution.kind === "clarification") {
          result = { status: "clarification", message: resolution.message };
          await deliverTurnResult(turn, result);
          return result;
        }

        const command = commandFor(input.chatId, draft, resolution.details);
        draft = undefined;
        const creation = await executeCommand(command);
        result = creation.result;
        await deliverTurnResult(turn, result);
        return result;
      } finally {
        releaseTurn();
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
            "Stripe Payment Links Telegram turn is invalid.",
            "stripe_payment_links_turn_rejected",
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
    if (acceptedTurns !== observedAcceptedTurns) continue;
    return;
  }
}
