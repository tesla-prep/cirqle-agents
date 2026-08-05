import { z } from "zod";

import type { InvoiceAgentConfiguration } from "./config.js";
import {
  readLocalInvoiceMedia,
  type LocalInvoiceMedia,
  type SupportedMediaType,
} from "./telegram-media.js";

const MAX_INGRESS_RESPONSE_BYTES = 64 * 1024;

const attachmentUploadResponseSchema = z
  .object({
    attachmentId: z.string().regex(/^[a-f0-9]{64}$/),
    inputRevisionId: z.string().min(1).max(200),
    mediaType: z.enum([
      "application/pdf",
      "image/jpeg",
      "image/png",
      "image/webp",
    ]),
    expiresAt: z.string().datetime({ offset: true }),
  })
  .strict();

export interface RemoteInvoiceAttachment {
  attachmentId: string;
  mediaType: SupportedMediaType;
  expiresAt: Date;
}

type GetAccessToken = (refresh?: boolean) => Promise<string>;

export class AttachmentIngressError extends Error {
  readonly code: "auth" | "delete" | "invalid_output" | "timeout" | "upload";

  constructor(code: "auth" | "delete" | "invalid_output" | "timeout" | "upload") {
    super(`Attachment ingress failed: ${code}.`);
    this.name = "AttachmentIngressError";
    this.code = code;
  }
}

async function readResponseTextBounded(response: Response): Promise<string> {
  if (!response.body) {
    throw new AttachmentIngressError("invalid_output");
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let byteSize = 0;

  while (true) {
    const chunk = await reader.read();
    if (chunk.done) {
      break;
    }
    byteSize += chunk.value.byteLength;
    if (byteSize > MAX_INGRESS_RESPONSE_BYTES) {
      await reader.cancel();
      throw new AttachmentIngressError("invalid_output");
    }
    chunks.push(chunk.value);
  }

  return Buffer.concat(chunks).toString("utf8");
}

function requestSignal(timeoutMs: number, signal?: AbortSignal): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
}

function classifyAttachmentFailure(
  error: unknown,
  fallback: "delete" | "upload",
): never {
  if (error instanceof AttachmentIngressError) {
    throw error;
  }

  const errorText = error instanceof Error ? `${error.name} ${error.message}` : "";
  if (/401|403|unauthori[sz]ed|forbidden/i.test(errorText)) {
    throw new AttachmentIngressError("auth");
  }
  if (/timeout|abort/i.test(errorText)) {
    throw new AttachmentIngressError("timeout");
  }
  throw new AttachmentIngressError(fallback);
}

export class AttachmentUploader {
  private readonly uploadUrl: string;
  private readonly getAccessToken: GetAccessToken;
  private readonly timeoutMs: number;

  constructor(
    configuration: InvoiceAgentConfiguration,
    getAccessToken: GetAccessToken,
  ) {
    this.uploadUrl = configuration.attachmentUploadUrl;
    this.getAccessToken = getAccessToken;
    this.timeoutMs = configuration.limits.mcpTimeoutMs;
  }

  async upload(options: {
    localMedia: LocalInvoiceMedia;
    inputRevisionId: string;
    signal?: AbortSignal;
  }): Promise<RemoteInvoiceAttachment> {
    try {
      const bytes = await readLocalInvoiceMedia(options.localMedia);
      const response = await this.fetchWithInvoiceAuth(
        this.uploadUrl,
        {
          method: "POST",
          headers: {
            "Content-Type": options.localMedia.mediaType,
            "X-Input-Revision-Id": options.inputRevisionId,
          },
          body: new Blob([Uint8Array.from(bytes)]),
        },
        options.signal,
      );
      if (response.status === 403) {
        throw new AttachmentIngressError("auth");
      }
      if (!response.ok) {
        throw new AttachmentIngressError("upload");
      }

      let payload: z.infer<typeof attachmentUploadResponseSchema>;
      try {
        payload = attachmentUploadResponseSchema.parse(
          JSON.parse(await readResponseTextBounded(response)),
        );
      } catch {
        throw new AttachmentIngressError("invalid_output");
      }
      if (
        payload.inputRevisionId !== options.inputRevisionId ||
        payload.mediaType !== options.localMedia.mediaType
      ) {
        throw new AttachmentIngressError("invalid_output");
      }

      return {
        attachmentId: payload.attachmentId,
        mediaType: payload.mediaType,
        expiresAt: new Date(payload.expiresAt),
      };
    } catch (error) {
      classifyAttachmentFailure(error, "upload");
    }
  }

  async delete(attachmentId: string, signal?: AbortSignal): Promise<void> {
    try {
      const deleteUrl = new URL(
        encodeURIComponent(attachmentId),
        this.uploadUrl.endsWith("/") ? this.uploadUrl : `${this.uploadUrl}/`,
      );
      const response = await this.fetchWithInvoiceAuth(
        deleteUrl,
        { method: "DELETE" },
        signal,
      );
      if (response.status === 404 || response.status === 410) {
        return;
      }
      if (response.status === 403) {
        throw new AttachmentIngressError("auth");
      }
      if (!response.ok) {
        throw new AttachmentIngressError("delete");
      }
    } catch (error) {
      classifyAttachmentFailure(error, "delete");
    }
  }

  private async fetchWithInvoiceAuth(
    url: string | URL,
    init: Omit<RequestInit, "headers" | "signal"> & {
      headers?: Record<string, string>;
    },
    signal?: AbortSignal,
  ): Promise<Response> {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const token = await this.getAccessToken(attempt === 1);
      const response = await fetch(url, {
        ...init,
        headers: {
          ...init.headers,
          Authorization: `Bearer ${token}`,
        },
        signal: requestSignal(this.timeoutMs, signal),
      });
      if (response.status !== 401) {
        return response;
      }
      await response.body?.cancel().catch(() => undefined);
    }

    throw new AttachmentIngressError("auth");
  }
}
