import {
  RespondIO,
  type GetMessageResponse,
  type SendMessageRequest,
} from "@respond-io/typescript-sdk";
import { z } from "zod";

import type { CustomerFacingConfiguration } from "./config.js";
import {
  providerEffectReceipt,
  type InboundCustomerMessage,
  type ProviderOwner,
  type ProviderEffectReceipt,
  type ReceptionDestination,
  type RoutingHistoryEntry,
} from "./contracts.js";
import { respondIoMessageText } from "./respond-io-message.js";

class RespondIoGatewayError extends Error {
  constructor(readonly code: "auth" | "contract" | "unavailable") {
    super(`Respond.io gateway failed: ${code}.`);
    this.name = "RespondIoGatewayError";
  }
}

function contactIdentifier(contactId: number): `id:${number}` {
  return `id:${contactId}`;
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

  async getCurrentProviderOwner(
    contactId: number,
  ): Promise<ProviderOwner> {
    const contact = await this.client.contacts.get(contactIdentifier(contactId));
    const assigneeId = contact.assignee?.id;
    if (assigneeId == null) return "unassigned";
    if (assigneeId === this.assignees.reception) return "reception";
    if (assigneeId === this.assignees.sales) return "sales";
    if (assigneeId === this.assignees.support) return "support";
    if (Object.values(this.assignees.humanByChannel).includes(assigneeId)) {
      return "human";
    }
    return "unrecognized";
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
      throw new RespondIoGatewayError("unavailable");
    }
    try {
      const current = await this.client.contacts.get(identifier);
      if (
        input.destination !== "human" &&
        current.assignee != null &&
        !this.isAutomatedAssignee(current.assignee.id)
      ) {
        return this.assignmentReceipt(input, "suppressed", null);
      }
      if (current.assignee?.id !== target) {
        await this.client.conversations.assign(identifier, { assignee: target });
      }
      const verified = await this.client.contacts.get(identifier);
      if (verified.assignee?.id !== target) {
        throw new RespondIoGatewayError("unavailable");
      }
      return this.assignmentReceipt(input, "confirmed", String(target));
    } catch {
      try {
        const reconciled = await this.client.contacts.get(identifier);
        if (reconciled.assignee?.id === target) {
          return this.assignmentReceipt(input, "confirmed", String(target));
        }
      } catch {
        // Temporal retries; every attempt reads the current owner before writing.
      }
      throw new RespondIoGatewayError("unavailable");
    }
  }

  async sendAcknowledgement(input: {
    decisionId: string;
    turn: InboundCustomerMessage;
    text: string;
    guidelinesResourceVersion: string;
    recordedAt: string;
  }): Promise<ProviderEffectReceipt> {
    return this.sendReply(input, "acknowledgement");
  }

  async sendAgentReply(input: {
    decisionId: string;
    expectedOwner: "sales" | "support";
    turn: InboundCustomerMessage;
    text: string;
    guidelinesResourceVersion: string;
    recordedAt: string;
  }): Promise<ProviderEffectReceipt> {
    return this.sendReply(input, "agent_reply");
  }

  async addInternalComment(input: {
    contactId: number;
    text: string;
  }): Promise<void> {
    await this.client.comments.create(contactIdentifier(input.contactId), {
      text: input.text,
    });
  }

  private async sendReply(
    input: {
      decisionId: string;
      turn: InboundCustomerMessage;
      text: string;
      guidelinesResourceVersion: string;
      recordedAt: string;
      expectedOwner?: "sales" | "support";
    },
    kind: "acknowledgement" | "agent_reply",
  ): Promise<ProviderEffectReceipt> {
    try {
      if (
        (await this.hasOperatorActivityAfter(input.turn)) ||
        !(await this.hasSafeOutboundOwner(
          input.turn.contactId,
          input.expectedOwner,
        ))
      ) {
        return this.replyReceipt(input, kind, "suppressed", null);
      }
    } catch {
      return this.replyReceipt(input, kind, "unknown", null);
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
      return this.replyReceipt(
        input,
        kind,
        "confirmed",
        String(response.messageId),
      );
    } catch {
      return this.replyReceipt(input, kind, "unknown", null);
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
        const text = respondIoMessageText(message.message)?.trim();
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
    return this.reconcileReply(input, "acknowledgement");
  }

  async reconcileAgentReply(input: {
    decisionId: string;
    turn: InboundCustomerMessage;
    text: string;
    guidelinesResourceVersion: string;
    recordedAt: string;
  }): Promise<ProviderEffectReceipt> {
    return this.reconcileReply(input, "agent_reply");
  }

  private async reconcileReply(
    input: {
      decisionId: string;
      turn: InboundCustomerMessage;
      text: string;
      guidelinesResourceVersion: string;
      recordedAt: string;
    },
    kind: "acknowledgement" | "agent_reply",
  ): Promise<ProviderEffectReceipt> {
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
        return this.replyReceipt(
          input,
          kind,
          "confirmed",
          String(candidate.messageId),
        );
      }
    } catch {
      // Reconciliation is read-only; an inconclusive read keeps the unknown receipt.
    }
    return this.replyReceipt(input, kind, "unknown", null);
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
      respondIoMessageText(message.message) === text &&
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

  private async hasSafeOutboundOwner(
    contactId: number,
    expectedOwner: "sales" | "support" | undefined,
  ): Promise<boolean> {
    const contact = await this.client.contacts.get(contactIdentifier(contactId));
    const assigneeId = contact.assignee?.id;
    if (assigneeId == null) return false;
    return expectedOwner == null
      ? this.isAutomatedAssignee(assigneeId)
      : assigneeId === this.assignees[expectedOwner];
  }

  private isAutomatedAssignee(assigneeId: number): boolean {
    return [
      this.assignees.reception,
      this.assignees.sales,
      this.assignees.support,
    ].includes(assigneeId);
  }

  private assignmentReceipt(
    input: { decisionId: string; recordedAt: string },
    status: ProviderEffectReceipt["status"],
    providerReference: string | null,
  ): ProviderEffectReceipt {
    return providerEffectReceipt({
      decisionId: input.decisionId,
      kind: "assignment",
      status,
      providerReference,
      recordedAt: input.recordedAt,
    });
  }

  private replyReceipt(
    input: {
      decisionId: string;
      recordedAt: string;
      guidelinesResourceVersion: string;
    },
    kind: "acknowledgement" | "agent_reply",
    status: ProviderEffectReceipt["status"],
    providerReference: string | null,
  ): ProviderEffectReceipt {
    return providerEffectReceipt({
      decisionId: input.decisionId,
      kind,
      status,
      providerReference,
      guidelinesResourceVersion: input.guidelinesResourceVersion,
      recordedAt: input.recordedAt,
    });
  }
}
