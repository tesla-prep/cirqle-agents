import type { CommandId, RunId } from "./identifiers.js";
import {
  commandResponseSchema,
  createSourceResponseSchema,
  emptyResponseSchema,
  openRunResponseSchema,
  type CreateSourceResponse,
  type OpenRunResponse,
} from "./contracts.js";
import { InvoiceHttpClient } from "./http-client.js";
import {
  invoiceCommandActor,
  type InvoiceActorIdentity,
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
  ): Promise<CreateSourceResponse> {
    return await this.jsonRequest(
      "v1/invoice/sources/text",
      "POST",
      { identity, text, supersedeOpenRun: true },
      createSourceResponseSchema,
    );
  }

  async createAttachmentSource(
    identity: InvoiceSourceIdentity,
    attachment: InvoiceAttachment,
    supplementalText?: string,
  ): Promise<CreateSourceResponse> {
    const form = new FormData();
    form.set(
      "metadata",
      JSON.stringify({
        identity,
        mediaType: attachment.mediaType,
        supersedeOpenRun: true,
        ...(supplementalText ? { supplementalText } : {}),
      }),
    );
    form.set(
      "attachment",
      new Blob([Uint8Array.from(attachment.bytes)], {
        type: attachment.mediaType,
      }),
      "invoice-input",
    );
    return await this.request(
      "v1/invoice/sources/attachment",
      { method: "POST", body: form },
      createSourceResponseSchema,
    );
  }

  async findOpenInvoiceRun(options: {
    channel: "telegram";
    updateId: number;
    chatId: number;
    actorId: number;
  } | {
    channel: "mcp";
    actorId: string;
  }): Promise<OpenRunResponse> {
    return await this.jsonRequest(
      "v1/invoice/open:find",
      "POST",
      options,
      openRunResponseSchema,
    );
  }

  async recordCommand(options: {
    runId: RunId;
    identity: InvoiceActorIdentity;
    kind: "reject" | "cancel";
  }): Promise<{ kind: "reject" | "cancel"; commandId: CommandId }> {
    return await this.jsonRequest(
      `v1/invoice/${encodeURIComponent(options.runId)}/commands`,
      "POST",
      {
        ...invoiceCommandActor(options.identity),
        kind: options.kind,
      },
      commandResponseSchema,
    );
  }
}

export type OpenInvoiceRun = Extract<OpenRunResponse, { status: "open" }>;
