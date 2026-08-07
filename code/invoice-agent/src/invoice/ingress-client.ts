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
  invoiceMessagesResponseSchema,
  openRunResponseSchema,
  type CreateSourceResponse,
  type InvoiceMessagesResponse,
  type OpenRunResponse,
} from "./contracts.js";
import { InvoiceHttpClient } from "./http-client.js";
import {
  invoiceCommandActor,
  type InvoiceActorIdentity,
  type InvoiceRunOwner,
  type InvoiceSourceIdentity,
} from "./source-identity.js";

export interface InvoiceAttachment {
  mediaType: string;
  bytes: Buffer;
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
    identity: InvoiceSourceIdentity,
    text: string,
    draftProvider?: PaymentDraftProvider,
  ): Promise<CreateSourceResponse> {
    return await this.jsonRequest(
      "v1/invoice/sources/text",
      "POST",
      {
        identity,
        text,
        ...(draftProvider ? { draftProvider } : {}),
      },
      createSourceResponseSchema,
    );
  }

  async createAttachmentSource(
    identity: InvoiceSourceIdentity,
    attachment: InvoiceAttachment,
    draftProvider?: PaymentDraftProvider,
    supplementalText?: string,
  ): Promise<CreateSourceResponse> {
    const form = new FormData();
    form.set(
      "metadata",
      JSON.stringify({
        identity,
        mediaType: attachment.mediaType,
        ...(draftProvider ? { draftProvider } : {}),
        ...(supplementalText ? { supplementalText } : {}),
      }),
    );
    form.set(
      "attachment",
      new Blob([Uint8Array.from(attachment.bytes)], { type: attachment.mediaType }),
      "invoice-input",
    );
    return await this.request(
      "v1/invoice/sources/attachment",
      { method: "POST", body: form },
      createSourceResponseSchema,
    );
  }

  async findOpenInvoiceRun(
    options:
      | { channel: "telegram"; updateId: number; chatId: number; actorId: number }
      | { channel: "mcp"; actorId: string },
  ): Promise<OpenRunResponse> {
    return await this.jsonRequest(
      "v1/invoice/open:find",
      "POST",
      options,
      openRunResponseSchema,
    );
  }

  async appendClarification(options: {
    runId: RunId;
    identity: InvoiceActorIdentity;
    text: string;
  }): Promise<{
    runId: RunId;
    snapshotId: SnapshotId;
    inputRevisionId: InputRevisionId;
    commandId: CommandId;
  }> {
    return await this.jsonRequest(
      `v1/invoice/${encodeURIComponent(options.runId)}/clarifications`,
      "POST",
      { ...invoiceCommandActor(options.identity), text: options.text },
      clarificationResponseSchema,
    );
  }

  async recordCommand(options: {
    runId: RunId;
    identity: InvoiceActorIdentity;
    kind: "provider" | "reject" | "cancel";
    provider?: PaymentDraftProvider;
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
    return await this.jsonRequest(
      `v1/invoice/${encodeURIComponent(options.runId)}/commands`,
      "POST",
      {
        ...invoiceCommandActor(options.identity),
        kind: options.kind,
        ...(options.provider ? { provider: options.provider } : {}),
      },
      commandResponseSchema,
    );
  }

  async listMessages(options: {
    runId: RunId;
    owner: InvoiceRunOwner;
  }): Promise<InvoiceMessagesResponse> {
    return await this.jsonRequest(
      `v1/invoice/${encodeURIComponent(options.runId)}:messages`,
      "POST",
      options.owner,
      invoiceMessagesResponseSchema,
    );
  }
}

export type OpenInvoiceRun = Extract<OpenRunResponse, { status: "open" }>;
