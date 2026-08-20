import type { StripePaymentLinksIngressConfiguration } from "./config.js";
import type { StripePaymentLinksTemporalClient } from "./temporal/client.js";
import type { StripeAgentRunProgress } from "./temporal/contracts.js";

export type StripePaymentLinksApplicationResult =
  | { status: "accepted" }
  | { status: "unauthorized" }
  | { status: "invalid_text" }
  | { status: "busy" };

export interface TelegramPaymentLinkRequest {
  chatId: number;
  messageId: number;
  senderUserId?: number;
  text: string;
}

export class StripePaymentLinksApplication {
  private readonly activeChats = new Set<number>();

  constructor(
    private readonly configuration: StripePaymentLinksIngressConfiguration,
    private readonly temporal: StripePaymentLinksTemporalClient,
  ) {}

  async handleTelegramText(
    input: TelegramPaymentLinkRequest,
    beforeDelivery: () => Promise<void>,
    progress?: (progress: StripeAgentRunProgress) => void,
  ): Promise<StripePaymentLinksApplicationResult> {
    const senderUserId = input.senderUserId;
    if (
      senderUserId === undefined ||
      !this.configuration.allowedTelegramUserIds.has(senderUserId)
    ) {
      return { status: "unauthorized" };
    }
    const text = input.text.trim();
    if (
      text.length === 0 ||
      text.length > this.configuration.limits.maxTextCharacters
    ) {
      return { status: "invalid_text" };
    }
    if (
      this.activeChats.has(input.chatId) ||
      this.activeChats.size >=
        this.configuration.limits.maxConcurrentRuns
    ) {
      return { status: "busy" };
    }

    this.activeChats.add(input.chatId);
    try {
      await this.temporal.submitTurn(
        {
          chatId: input.chatId,
          messageId: input.messageId,
          senderUserId,
          text,
        },
        beforeDelivery,
        progress,
      );
      return { status: "accepted" };
    } finally {
      this.activeChats.delete(input.chatId);
    }
  }
}
