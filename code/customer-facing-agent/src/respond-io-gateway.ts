import {
  RespondIO,
  type GetMessageResponse,
  type Message,
  type SendMessageRequest,
} from "@respond-io/typescript-sdk";
import { z } from "zod";

import type { CustomerFacingConfiguration } from "./config.js";
import type {
  InboundCustomerMessage,
  ProviderEffectReceipt,
  ReceptionDestination,
  RoutingHistoryEntry,
} from "./contracts.js";

class RespondIoGatewayError extends Error {
  constructor(readonly code: "auth" | "contract" | "unavailable") {
    super(`Respond.io gateway failed: ${code}.`);
    this.name = "RespondIoGatewayError";
  }
}

function contactIdentifier(contactId: number): `id:${number}` {
  return `id:${contactId}`;
}

function textFromMessage(message: Message): string | null {
  if (message.type === "text" || message.type === "email") return message.text;
  return null;
}

const sendMessageResponseSchema = z
  .object({ messageId: z.number().int().positive().safe() })
  .passthrough();

export class RespondIoGateway {
  private readonly client: RespondIO;
  private readonly assignees: CustomerFacingConfiguration["respondIo"]["assignees"];
  private readonly apiToken: string;
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly routingHistoryMessages: number;

  constructor(configuration: CustomerFacingConfiguration) {
    this.assignees = configuration.respondIo.assignees;
    this.apiToken = configuration.respondIo.apiToken;
    this.baseUrl = configuration.respondIo.baseUrl.replace(/\/$/, "");
    this.timeoutMs = configuration.limits.respondIoTimeoutMs;
    this.routingHistoryMessages = configuration.limits.routingHistoryMessages;
    this.client = new RespondIO({
      apiToken: configuration.respondIo.apiToken,
      baseUrl: configuration.respondIo.baseUrl,
      maxRetries: 3,
      timeout: configuration.limits.respondIoTimeoutMs,
    });
  }

  async preflight(): Promise<void> {
    try {
      const ids = [
        this.assignees.reception,
        this.assignees.sales,
        this.assignees.support,
        ...new Set(Object.values(this.assignees.humanByChannel)),
      ];
      const users = await Promise.all(ids.map(async id => await this.client.space.getUser(id)));
      if (users.some((user, index) => user.id !== ids[index])) {
        throw new RespondIoGatewayError("contract");
      }
    } catch (error) {
      if (error instanceof RespondIoGatewayError) throw error;
      throw new RespondIoGatewayError("auth");
    }
  }

  async ensureAssignment(input: {
    decisionId: string;
    contactId: number;
    destination: ReceptionDestination;
    recordedAt: string;
    turn: InboundCustomerMessage;
  }): Promise<ProviderEffectReceipt> {
    const target =
      input.destination === "human"
        ? this.assignees.humanByChannel[input.turn.channel]
        : this.assignees[input.destination];
    const identifier = contactIdentifier(input.contactId);
    try {
      if (await this.hasOperatorActivityAfter(input.turn)) {
        return this.assignmentReceipt(input, "suppressed", null);
      }
    } catch {
      return this.assignmentReceipt(input, "unknown", null);
    }
    try {
      const current = await this.client.contacts.get(identifier);
      if (current.assignee?.id !== target) {
        await this.client.conversations.assign(identifier, { assignee: target });
      }
      const verified = await this.client.contacts.get(identifier);
      if (verified.assignee?.id !== target) {
        return this.assignmentReceipt(input, "unknown", null);
      }
      return this.assignmentReceipt(input, "confirmed", String(target));
    } catch {
      try {
        const reconciled = await this.client.contacts.get(identifier);
        if (reconciled.assignee?.id === target) {
          return this.assignmentReceipt(input, "confirmed", String(target));
        }
      } catch {
        // The provider result remains unknown. Assignment is never replayed blindly.
      }
      return this.assignmentReceipt(input, "unknown", null);
    }
  }

  async sendAcknowledgement(input: {
    decisionId: string;
    turn: InboundCustomerMessage;
    text: string;
    guidelinesResourceVersion: string;
    recordedAt: string;
  }): Promise<ProviderEffectReceipt> {
    try {
      if (await this.hasOperatorActivityAfter(input.turn)) {
        return this.acknowledgementReceipt(input, "suppressed", null);
      }
    } catch {
      return this.acknowledgementReceipt(input, "unknown", null);
    }
    try {
      const request: SendMessageRequest = {
        channelId: input.turn.providerChannelId,
        message:
          input.turn.channel === "email"
            ? {
                type: "email",
                text: input.text,
                ...(input.turn.emailReplyToMessageId
                  ? { replyToMessageId: input.turn.emailReplyToMessageId }
                  : {}),
              }
            : { type: "text", text: input.text },
      };
      const response = await this.sendMessageOnce(input.turn.contactId, request);
      return this.acknowledgementReceipt(
        input,
        "confirmed",
        String(response.messageId),
      );
    } catch {
      return this.acknowledgementReceipt(input, "unknown", null);
    }
  }

  async getRoutingHistory(
    turn: InboundCustomerMessage,
  ): Promise<readonly RoutingHistoryEntry[]> {
    const response = await this.client.messaging.list(
      contactIdentifier(turn.contactId),
      { limit: 20 },
    );
    return response.items
      .filter(
        message =>
          message.channelId === turn.providerChannelId &&
          String(message.messageId) !== turn.sourceMessageId,
      )
      .map(message => {
        const text = textFromMessage(message.message)?.trim();
        if (!text) return null;
        return {
          messageId: String(message.messageId),
          actor:
            message.traffic === "incoming"
              ? ("customer" as const)
              : message.sender?.source === "user"
                ? ("operator" as const)
                : ("agent" as const),
          text: text.slice(0, 2_000),
        };
      })
      .filter((entry): entry is RoutingHistoryEntry => entry !== null)
      .sort((left, right) => Number(left.messageId) - Number(right.messageId))
      .slice(-this.routingHistoryMessages);
  }

  private async sendMessageOnce(
    contactId: number,
    request: SendMessageRequest,
  ): Promise<{ messageId: number }> {
    const response = await fetch(
      `${this.baseUrl}/contact/${contactIdentifier(contactId)}/message`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${this.apiToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(request),
        redirect: "error",
        signal: AbortSignal.timeout(this.timeoutMs),
      },
    );
    if (!response.ok) throw new RespondIoGatewayError("unavailable");
    return sendMessageResponseSchema.parse(await response.json());
  }

  async reconcileAcknowledgement(input: {
    decisionId: string;
    turn: InboundCustomerMessage;
    text: string;
    guidelinesResourceVersion: string;
    recordedAt: string;
  }): Promise<ProviderEffectReceipt> {
    try {
      const response = await this.client.messaging.list(
        contactIdentifier(input.turn.contactId),
        { limit: 20 },
      );
      const sourceMessageId = Number(input.turn.sourceMessageId);
      const candidate = response.items.find(message =>
        this.matchesAcknowledgement(
          message,
          input.turn.providerChannelId,
          input.text,
          sourceMessageId,
        ),
      );
      if (candidate) {
        return this.acknowledgementReceipt(
          input,
          "confirmed",
          String(candidate.messageId),
        );
      }
    } catch {
      // Reconciliation is read-only; an inconclusive read keeps the unknown receipt.
    }
    return this.acknowledgementReceipt(input, "unknown", null);
  }

  private matchesAcknowledgement(
    message: GetMessageResponse,
    channelId: number,
    text: string,
    sourceMessageId: number,
  ): boolean {
    return (
      message.traffic === "outgoing" &&
      message.channelId === channelId &&
      message.sender?.source === "api" &&
      textFromMessage(message.message) === text &&
      Number.isSafeInteger(sourceMessageId) &&
      message.messageId > sourceMessageId
    );
  }

  private async hasOperatorActivityAfter(
    turn: InboundCustomerMessage,
  ): Promise<boolean> {
    const sourceMessageId = Number(turn.sourceMessageId);
    if (!Number.isSafeInteger(sourceMessageId)) return true;
    const response = await this.client.messaging.list(
      contactIdentifier(turn.contactId),
      { limit: 20 },
    );
    return response.items.some(
      message =>
        message.traffic === "outgoing" &&
        message.sender?.source === "user" &&
        message.messageId > sourceMessageId,
    );
  }

  private assignmentReceipt(
    input: { decisionId: string; recordedAt: string },
    status: ProviderEffectReceipt["status"],
    providerReference: string | null,
  ): ProviderEffectReceipt {
    return {
      receiptId: `receipt:${input.decisionId}:assignment`,
      decisionId: input.decisionId,
      kind: "assignment",
      status,
      providerReference,
      guidelinesResourceVersion: null,
      recordedAt: input.recordedAt,
    };
  }

  private acknowledgementReceipt(
    input: {
      decisionId: string;
      recordedAt: string;
      guidelinesResourceVersion: string;
    },
    status: ProviderEffectReceipt["status"],
    providerReference: string | null,
  ): ProviderEffectReceipt {
    return {
      receiptId: `receipt:${input.decisionId}:acknowledgement`,
      decisionId: input.decisionId,
      kind: "acknowledgement",
      status,
      providerReference,
      guidelinesResourceVersion: input.guidelinesResourceVersion,
      recordedAt: input.recordedAt,
    };
  }
}
