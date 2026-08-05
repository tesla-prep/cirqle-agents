import type { SnapshotClientConfiguration } from "../config.js";
import {
  readLocalInvoiceMedia,
  type LocalInvoiceMedia,
} from "../telegram-media.js";
import type { TelegramInboundMessage } from "../telegram-inbound-message.js";
import type {
  ApprovalId,
  CommandId,
  InputRevisionId,
  RunId,
  SnapshotId,
} from "./identifiers.js";
import {
  clarificationResponseSchema,
  commandResponseSchema,
  createSourceResponseSchema,
  emptyResponseSchema,
  openRunResponseSchema,
  type CreateSourceResponse,
  type OpenRunResponse,
} from "./snapshot-contracts.js";
import { SnapshotHttpClient } from "./snapshot-http-client.js";

function telegramIdentity(message: TelegramInboundMessage): object {
  return {
    channel: "telegram",
    updateId: message.updateId,
    chatId: message.chatId,
    messageId: message.messageId,
    sentAt: message.sentAt,
    ...(message.senderTelegramUserId === undefined
      ? {}
      : { actorId: message.senderTelegramUserId }),
  };
}

export class InvoiceIngressSnapshotClient extends SnapshotHttpClient {
  constructor(configuration: SnapshotClientConfiguration) {
    super(configuration);
  }

  async preflight(): Promise<void> {
    await this.request(
      "v1/durable-runs/preflight",
      { method: "GET" },
      emptyResponseSchema,
    );
  }

  async createTextSource(
    message: TelegramInboundMessage,
    text: string,
  ): Promise<CreateSourceResponse> {
    return await this.jsonRequest(
      "v1/durable-runs/invoice/sources/text",
      "POST",
      { identity: telegramIdentity(message), text },
      createSourceResponseSchema,
    );
  }

  async createAttachmentSource(
    message: TelegramInboundMessage,
    localMedia: LocalInvoiceMedia,
    supplementalText?: string,
  ): Promise<CreateSourceResponse> {
    const form = new FormData();
    const bytes = await readLocalInvoiceMedia(localMedia);
    form.set(
      "metadata",
      JSON.stringify({
        identity: telegramIdentity(message),
        mediaType: localMedia.mediaType,
        ...(supplementalText ? { supplementalText } : {}),
      }),
    );
    form.set(
      "attachment",
      new Blob([Uint8Array.from(bytes)], { type: localMedia.mediaType }),
      "invoice-input",
    );
    return await this.request(
      "v1/durable-runs/invoice/sources/attachment",
      { method: "POST", body: form },
      createSourceResponseSchema,
    );
  }

  async findOpenInvoiceRun(options: {
    chatId: number;
    actorId: number;
  }): Promise<OpenRunResponse> {
    return await this.jsonRequest(
      "v1/durable-runs/invoice/open:find",
      "POST",
      { channel: "telegram", ...options },
      openRunResponseSchema,
    );
  }

  async appendClarification(options: {
    runId: RunId;
    updateId: number;
    messageId: number;
    chatId: number;
    actorId: number;
    text: string;
  }): Promise<{
    runId: RunId;
    snapshotId: SnapshotId;
    inputRevisionId: InputRevisionId;
    commandId: CommandId;
  }> {
    return await this.jsonRequest(
      `v1/durable-runs/${encodeURIComponent(options.runId)}/invoice/clarifications`,
      "POST",
      options,
      clarificationResponseSchema,
    );
  }

  async recordCommand(options: {
    runId: RunId;
    kind: "approve" | "reject" | "cancel" | "status";
    updateId: number;
    messageId: number;
    chatId: number;
    actorId: number;
  }): Promise<
    | { kind: "approve"; commandId: CommandId; approvalId: ApprovalId }
    | { kind: "reject" | "cancel" | "status"; commandId: CommandId }
  > {
    return await this.jsonRequest(
      `v1/durable-runs/${encodeURIComponent(options.runId)}/invoice/commands`,
      "POST",
      options,
      commandResponseSchema,
    );
  }
}

export type OpenInvoiceRun = Extract<OpenRunResponse, { status: "open" }>;
