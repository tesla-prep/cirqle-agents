import {
  readLocalInvoiceMedia,
  type LocalInvoiceMedia,
} from "../telegram-media.js";
import type { TelegramInboundMessage } from "../telegram-inbound-message.js";
import type {
  CommandId,
  InputRevisionId,
  RunId,
  SnapshotId,
} from "./identifiers.js";
import type { PaymentDraftProvider } from "../payment-draft-domain.js";
import {
  clarificationResponseSchema,
  commandResponseSchema,
  createSourceResponseSchema,
  emptyResponseSchema,
  openRunResponseSchema,
  type CreateSourceResponse,
  type OpenRunResponse,
} from "./contracts.js";
import { InvoiceHttpClient } from "./http-client.js";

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

export class InvoiceIngressClient extends InvoiceHttpClient {
  async preflight(): Promise<void> {
    await this.request(
      "v1/invoice/preflight",
      { method: "GET" },
      emptyResponseSchema,
    );
  }

  async createTextSource(
    message: TelegramInboundMessage,
    text: string,
    draftProvider?: PaymentDraftProvider,
  ): Promise<CreateSourceResponse> {
    return await this.jsonRequest(
      "v1/invoice/sources/text",
      "POST",
      {
        identity: telegramIdentity(message),
        text,
        ...(draftProvider ? { draftProvider } : {}),
      },
      createSourceResponseSchema,
    );
  }

  async createAttachmentSource(
    message: TelegramInboundMessage,
    localMedia: LocalInvoiceMedia,
    draftProvider?: PaymentDraftProvider,
    supplementalText?: string,
  ): Promise<CreateSourceResponse> {
    const form = new FormData();
    const bytes = await readLocalInvoiceMedia(localMedia);
    form.set(
      "metadata",
      JSON.stringify({
        identity: telegramIdentity(message),
        mediaType: localMedia.mediaType,
        ...(draftProvider ? { draftProvider } : {}),
        ...(supplementalText ? { supplementalText } : {}),
      }),
    );
    form.set(
      "attachment",
      new Blob([Uint8Array.from(bytes)], { type: localMedia.mediaType }),
      "invoice-input",
    );
    return await this.request(
      "v1/invoice/sources/attachment",
      { method: "POST", body: form },
      createSourceResponseSchema,
    );
  }

  async findOpenInvoiceRun(options: {
    updateId: number;
    chatId: number;
    actorId: number;
  }): Promise<OpenRunResponse> {
    return await this.jsonRequest(
      "v1/invoice/open:find",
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
    const { runId, ...body } = options;
    return await this.jsonRequest(
      `v1/invoice/${encodeURIComponent(runId)}/clarifications`,
      "POST",
      body,
      clarificationResponseSchema,
    );
  }

  async recordCommand(options: {
    runId: RunId;
    kind: "provider" | "reject" | "cancel";
    provider?: PaymentDraftProvider;
    updateId: number;
    messageId: number;
    chatId: number;
    actorId: number;
  }): Promise<
    | {
        kind: "provider";
        commandId: CommandId;
        snapshotId: SnapshotId;
        inputRevisionId: InputRevisionId;
        provider: PaymentDraftProvider;
      }
    | { kind: "reject" | "cancel"; commandId: CommandId }
  > {
    const { runId, ...body } = options;
    return await this.jsonRequest(
      `v1/invoice/${encodeURIComponent(runId)}/commands`,
      "POST",
      body,
      commandResponseSchema,
    );
  }
}

export type OpenInvoiceRun = Extract<OpenRunResponse, { status: "open" }>;
