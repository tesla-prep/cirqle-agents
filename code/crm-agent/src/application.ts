import type { Agent } from "@openai/agents";

import { BoundedRunAdmission } from "./admission.js";
import type { CrmAgentConfiguration } from "./config.js";
import type { ConversationOutcome, CrmResult } from "./contracts.js";
import type {
  CrmAgentRuntime,
  CrmRunProgressSink,
  CrmRunResult,
  CrmRunState,
} from "./runtime.js";

type TelegramTurn = { role: "user" | "assistant"; text: string };
type TelegramState = {
  outcomeId: string;
  expiresAt: number;
  turns: TelegramTurn[];
};

export type AgentOutcomeResult =
  | { kind: "terminal"; result: CrmResult }
  | { kind: "busy" };

export type TelegramResult =
  | { kind: "terminal"; result: CrmResult }
  | { kind: "conversation"; message: string; workedMs: number }
  | { kind: "unauthorized" }
  | { kind: "invalid_text" }
  | { kind: "busy" };

export class CrmApplication {
  private readonly admission: BoundedRunAdmission;
  private readonly telegramState = new Map<number, TelegramState>();

  constructor(
    private readonly configuration: CrmAgentConfiguration,
    private readonly approvedOutcomeAgent: Agent<CrmRunState>,
    private readonly telegramAgent: Agent<CrmRunState>,
    private readonly runtime: CrmAgentRuntime,
  ) {
    this.admission = new BoundedRunAdmission(
      configuration.limits.maxConcurrentRuns,
    );
  }

  isTelegramUserAuthorized(senderUserId: number | undefined): boolean {
    return (
      senderUserId !== undefined &&
      this.configuration.allowedTelegramUserIds.has(senderUserId)
    );
  }

  async handleApprovedAgentOutcome(
    clientId: string,
    outcome: ConversationOutcome,
  ): Promise<AgentOutcomeResult> {
    const boundOutcome = { ...outcome, producer: clientId };
    const admitted = await this.admission.run(
      `agent:${clientId}:${outcome.outcomeId}`,
      async () =>
        await this.runtime.run(
          this.approvedOutcomeAgent,
          JSON.stringify({ source: "approved_agent", outcome: boundOutcome }),
          {
            source: "approved_agent",
            expectedOutcomeId: boundOutcome.outcomeId,
            expectedProducer: boundOutcome.producer,
            expectedOutcome: boundOutcome,
          },
        ),
    );
    if (!admitted.accepted) return { kind: "busy" };
    return this.requireTerminal(admitted.value);
  }

  async handleTelegramText(
    input: {
      chatId: number;
      messageId: number;
      senderUserId?: number;
      text: string;
    },
    progress?: CrmRunProgressSink,
  ): Promise<TelegramResult> {
    const senderUserId = input.senderUserId;
    if (!this.isTelegramUserAuthorized(senderUserId)) {
      return { kind: "unauthorized" };
    }
    const text = input.text.trim();
    if (
      text.length === 0 ||
      text.length > this.configuration.limits.maxTextCharacters
    ) {
      return { kind: "invalid_text" };
    }
    const now = Date.now();
    const previous = this.telegramState.get(input.chatId);
    const state =
      previous && previous.expiresAt > now
        ? previous
        : {
            outcomeId: `telegram-${input.chatId}-${input.messageId}`,
            expiresAt: now + this.configuration.limits.clarificationTtlMs,
            turns: [],
          };
    if (previous && previous.expiresAt <= now) {
      this.telegramState.delete(input.chatId);
    }

    const admitted = await this.admission.run(
      `telegram:${input.chatId}`,
      async () => {
        const producer = `telegram-user-${senderUserId}`;
        return await this.runtime.run(
          this.telegramAgent,
          JSON.stringify({
            source: "telegram",
            outcomeId: state.outcomeId,
            producer,
            conversation: state.turns,
            currentMessage: text,
          }),
          {
            source: "telegram",
            expectedOutcomeId: state.outcomeId,
            expectedProducer: producer,
            ...(progress ? { progress } : {}),
          },
        );
      },
    );
    if (!admitted.accepted) return { kind: "busy" };
    if (admitted.value.kind === "terminal") {
      this.telegramState.delete(input.chatId);
      return admitted.value;
    }
    const assistantText = admitted.value.message;
    this.telegramState.set(input.chatId, {
      outcomeId: state.outcomeId,
      expiresAt: Date.now() + this.configuration.limits.clarificationTtlMs,
      turns: [
        ...state.turns,
        { role: "user", text },
        { role: "assistant", text: assistantText },
      ],
    });
    return admitted.value;
  }

  private requireTerminal(result: CrmRunResult): AgentOutcomeResult {
    if (result.kind !== "terminal") {
      throw new Error("Approved-agent run returned clarification prose.");
    }
    return result;
  }
}
