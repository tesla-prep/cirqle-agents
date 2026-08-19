import {
  allHandlersFinished,
  ApplicationFailure,
  condition,
  defineUpdate,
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
  startToCloseTimeout: "1 minute",
  scheduleToCloseTimeout: "4 minutes",
  retry: {
    maximumAttempts: 3,
    initialInterval: "2 seconds",
    maximumInterval: "20 seconds",
  },
});

const paymentLinkTurnUpdate = defineUpdate<
  PaymentLinkTurnResult,
  [StripePaymentLinksTurnInput]
>(STRIPE_PAYMENT_LINKS_TURN_UPDATE);

// Stripe may prune idempotency keys after 24 hours. Never replay an unknown
// creation once it is close to that boundary, because the same key could then
// create a second link instead of returning the first result.
const IDEMPOTENCY_RETRY_WINDOW_MS = 23 * 60 * 60 * 1_000;

interface UnresolvedOperation {
  command: PaymentLinkCommand;
  retryUntilMs: number;
}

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
  unresolved: boolean;
}> {
  try {
    const outcome = await createStripePaymentLink(command);
    if (outcome.status === "created") {
      return {
        result: { status: "created", receipt: outcome.receipt },
        unresolved: false,
      };
    }
    if (outcome.status === "unknown") {
      return {
        result: { status: "failed", reason: "unverified" },
        unresolved: true,
      };
    }
    return {
      result: { status: "failed", reason: outcome.reason },
      unresolved: false,
    };
  } catch {
    return {
      result: { status: "failed", reason: "unavailable" },
      unresolved: true,
    };
  }
}

export async function stripePaymentLinksTelegramWorkflow(
  input: StripePaymentLinksWorkflowInput,
): Promise<void> {
  let draft: PaymentLinkDraft | undefined;
  let unresolvedOperation: UnresolvedOperation | undefined;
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
        if (unresolvedOperation) {
          if (Date.now() >= unresolvedOperation.retryUntilMs) {
            return { status: "failed", reason: "unverified" };
          }
          const retry = await executeCommand(unresolvedOperation.command);
          if (!retry.unresolved) unresolvedOperation = undefined;
          return retry.result;
        }

        let resolution;
        try {
          resolution = await interpretPaymentLinkRequest({
            currentMessage: turn.text,
            messageId: turn.messageId,
            ...(draft ? { draft } : {}),
          });
        } catch {
          return { status: "failed", reason: "unavailable" };
        }
        draft = resolution.draft;
        if (resolution.kind === "clarification") {
          return { status: "clarification", message: resolution.message };
        }

        const command = commandFor(input.chatId, draft, resolution.details);
        unresolvedOperation = {
          command,
          retryUntilMs: Date.now() + IDEMPOTENCY_RETRY_WINDOW_MS,
        };
        draft = undefined;
        const creation = await executeCommand(command);
        if (!creation.unresolved) unresolvedOperation = undefined;
        return creation.result;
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
    if (unresolvedOperation) {
      await condition(() => acceptedTurns !== observedAcceptedTurns);
      continue;
    }
    const turnAccepted = await condition(
      () => acceptedTurns !== observedAcceptedTurns,
      input.idleTimeoutMs,
    );
    if (turnAccepted) continue;
    await condition(allHandlersFinished);
    if (acceptedTurns !== observedAcceptedTurns || unresolvedOperation) continue;
    return;
  }
}
