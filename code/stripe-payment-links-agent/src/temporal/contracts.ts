import type {
  PaymentLinkCommand,
  PaymentLinkDraft,
  PaymentLinkResolution,
  PaymentLinkCreationOutcome,
  PaymentLinkTurnResult,
} from "../domain.js";
import type {
  PaymentLinkDeliveryInput,
  PaymentLinkDeliveryOutcome,
} from "../telegram-delivery.js";

export const STRIPE_PAYMENT_LINKS_WORKFLOW_NAME =
  "stripePaymentLinksTelegramWorkflow";
export const STRIPE_PAYMENT_LINKS_TURN_UPDATE =
  "processStripePaymentLinksTurn";
export const STRIPE_PAYMENT_LINKS_DELIVERY_READY_SIGNAL =
  "stripePaymentLinksDeliveryReady";

export interface StripePaymentLinksWorkflowInput {
  chatId: number;
  idleTimeoutMs: number;
}

export interface StripePaymentLinksTurnInput {
  chatId: number;
  messageId: number;
  senderUserId: number;
  text: string;
}

interface InterpretPaymentLinkRequestInput {
  currentMessage: string;
  messageId: number;
  draft?: PaymentLinkDraft;
}

export interface StripePaymentLinksActivities {
  interpretPaymentLinkRequest(
    input: InterpretPaymentLinkRequestInput,
  ): Promise<PaymentLinkResolution>;
  createStripePaymentLink(
    command: PaymentLinkCommand,
  ): Promise<PaymentLinkCreationOutcome>;
  deliverPaymentLinkResult(
    input: PaymentLinkDeliveryInput,
  ): Promise<PaymentLinkDeliveryOutcome>;
}

export type { PaymentLinkTurnResult };
