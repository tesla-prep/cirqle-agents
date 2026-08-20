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
import type { TelegramThinkingProgress } from "@cirqle/telegram";

export const STRIPE_PAYMENT_LINKS_TURN_UPDATE =
  "processStripePaymentLinksTurn";
export const STRIPE_PAYMENT_LINKS_DELIVERY_READY_SIGNAL =
  "stripePaymentLinksDeliveryReady";
export const STRIPE_AGENT_WORKFLOW_NAME = "stripeAgentTelegramWorkflow";
export const STRIPE_AGENT_MCP_WORKFLOW_NAME =
  "stripeAgentMcpConversationWorkflow";
export const STRIPE_AGENT_TURN_UPDATE = "processStripeAgentTurn";
export const STRIPE_AGENT_DELIVERY_READY_SIGNAL = "stripeAgentDeliveryReady";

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

export type StripeAgentConversationTurn = {
  role: "user" | "assistant";
  text: string;
};

export interface StripeAgentRunResult {
  message: string;
  workedMs: number;
}

export type StripeAgentRunProgress = TelegramThinkingProgress;

export interface StripeAgentMcpConversationInput {
  clientId: string;
  requestId: string;
  question: string;
  conversation: StripeAgentConversationTurn[];
}

interface StripeAgentTurnActivityInput extends StripePaymentLinksTurnInput {
  conversation: StripeAgentConversationTurn[];
}

interface StripeAgentMcpTurnActivityInput {
  currentMessage: string;
  conversation: StripeAgentConversationTurn[];
}

interface StripeAgentDeliveryInput {
  deliveryId: string;
  chatId: number;
  replyToMessageId: number;
  result: StripeAgentRunResult;
}

interface InterpretPaymentLinkRequestInput {
  currentMessage: string;
  messageId: number;
  draft?: PaymentLinkDraft;
}

export interface StripePaymentLinksActivities {
  processStripeAgentTurn(
    input: StripeAgentTurnActivityInput,
  ): Promise<StripeAgentRunResult>;
  processStripeAgentMcpTurn(
    input: StripeAgentMcpTurnActivityInput,
  ): Promise<StripeAgentRunResult>;
  deliverStripeAgentResult(
    input: StripeAgentDeliveryInput,
  ): Promise<PaymentLinkDeliveryOutcome>;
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
