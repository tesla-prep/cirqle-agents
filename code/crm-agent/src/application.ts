import { BoundedRunAdmission } from "./admission.js";
import type { CrmAgentConfiguration } from "./config.js";
import type {
  ConversationOutcome,
  CrmQuestion,
  CrmResult,
} from "./contracts.js";
import type { CrmRunProgressSink } from "./runtime.js";
import type { DirectRequestExecutionResult } from "./direct-request.js";
import type { TelegramReviewAction } from "./review.js";
import type { CrmTemporalClient } from "./temporal/workflow-client.js";
import type { TelegramText } from "./telegram-text.js";

export type AgentOutcomeResult =
  | { kind: "terminal"; result: CrmResult }
  | { kind: "busy" };

export type CrmConversationResult =
  | { kind: "terminal"; result: CrmResult }
  | { kind: "conversation"; message: string; workedMs: number }
  | { kind: "direct"; result: DirectRequestExecutionResult }
  | { kind: "busy" };

export type TelegramResult =
  | { kind: "terminal"; result: CrmResult }
  | { kind: "conversation"; message: string; workedMs: number }
  | {
      kind: "review";
      message: string;
      finalizedTelegramMessageIds: number[];
    }
  | { kind: "direct"; result: DirectRequestExecutionResult }
  | { kind: "unauthorized" }
  | { kind: "invalid_text" }
  | { kind: "busy" };

export class CrmApplication {
  private readonly admission: BoundedRunAdmission;

  constructor(
    private readonly configuration: CrmAgentConfiguration,
    private readonly temporal: CrmTemporalClient,
  ) {
    this.admission = new BoundedRunAdmission(
      configuration.limits.maxConcurrentRuns,
    );
  }

  isTelegramMessageAuthorized(input: Pick<
    TelegramText,
    "chatId" | "chatType" | "senderUserId"
  >): boolean {
    if (input.senderUserId === undefined) return false;
    if (input.chatType === "private") {
      return this.configuration.allowedTelegramUserIds.has(input.senderUserId);
    }
    return (
      (input.chatType === "group" || input.chatType === "supergroup") &&
      input.chatId === this.configuration.telegramChatId
    );
  }

  isTelegramReviewChat(chatId: number): boolean {
    return chatId === this.configuration.telegramChatId;
  }

  async handleApprovedAgentOutcome(
    clientId: string,
    outcome: ConversationOutcome,
  ): Promise<AgentOutcomeResult> {
    const boundOutcome = { ...outcome, producer: clientId };
    const admitted = await this.admission.run(
      `agent:${clientId}:${outcome.outcomeId}`,
      async () =>
        await this.temporal.executeApprovedOutcome({
          clientId,
          outcome: boundOutcome,
        }),
    );
    if (!admitted.accepted) return { kind: "busy" };
    return { kind: "terminal", result: admitted.value };
  }

  async handleMcpConversation(
    clientId: string,
    question: CrmQuestion,
  ): Promise<CrmConversationResult> {
    const admitted = await this.admission.run(
      `mcp:${clientId}:${question.requestId}`,
      async () =>
        await this.temporal.executeMcpConversation({
          clientId,
          requestId: question.requestId,
          question: question.question,
          conversation: question.conversation ?? [],
        }),
    );
    if (!admitted.accepted) return { kind: "busy" };
    return admitted.value;
  }

  async handleTelegramText(
    input: {
      chatId: number;
      chatType: TelegramText["chatType"];
      messageId: number;
      senderUserId?: number;
      text: string;
      replyToMessageId?: number;
      reviewAction?: TelegramReviewAction;
    },
    progress?: CrmRunProgressSink,
  ): Promise<TelegramResult> {
    const senderUserId = input.senderUserId;
    if (
      senderUserId === undefined ||
      !this.isTelegramMessageAuthorized(input)
    ) {
      return { kind: "unauthorized" };
    }
    const text = input.text.trim();
    if (
      text.length === 0 ||
      text.length > this.configuration.limits.maxTextCharacters
    ) {
      return { kind: "invalid_text" };
    }
    if (this.isTelegramReviewChat(input.chatId)) {
      const review = await this.temporal.executeTelegramReviewMessage({
        chatId: input.chatId,
        messageId: input.messageId,
        senderUserId,
        text,
        ...(input.replyToMessageId === undefined
          ? {}
          : { replyToMessageId: input.replyToMessageId }),
        ...(input.reviewAction === undefined
          ? {}
          : { action: input.reviewAction }),
      });
      if (review.handled || input.reviewAction !== undefined) {
        return {
          kind: "review",
          message:
            review.message ?? "This proposal is no longer available for review.",
          finalizedTelegramMessageIds:
            review.finalizedTelegramMessageIds ?? [],
        };
      }
    }
    const admitted = await this.admission.run(
      `telegram:${input.chatId}`,
      async () =>
        await this.temporal.executeTelegramTurn(
          {
            chatId: input.chatId,
            messageId: input.messageId,
            senderUserId,
            text,
          },
          this.configuration.limits.clarificationTtlMs,
          progress,
        ),
    );
    if (!admitted.accepted) return { kind: "busy" };
    return admitted.value;
  }
}
