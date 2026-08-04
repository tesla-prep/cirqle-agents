import { z } from "zod";

import type { InvoiceAgentConfiguration } from "./config.js";
import {
  readLocalInvoiceMedia,
  type LocalInvoiceMedia,
  type SupportedMediaType,
} from "./telegram-media.js";

const MAX_INGRESS_RESPONSE_BYTES = 64 * 1024;

const attachmentUploadResponseSchema = z.object({
  attachment_id: z.string().regex(/^[A-Za-z0-9_-]{16,256}$/),
  media_type: z.enum([
    "application/pdf",
    "image/jpeg",
    "image/png",
    "image/webp",
  ]),
  expires_at: z.string().datetime({ offset: true }),
});

export interface RemoteInvoiceAttachment {
  attachmentId: string;
  mediaType: SupportedMediaType;
  expiresAt: Date;
}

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
  private readonly authToken: string;
  private readonly timeoutMs: number;

  constructor(configuration: InvoiceAgentConfiguration) {
    this.uploadUrl = configuration.attachmentUploadUrl;
    this.authToken = configuration.attachmentAuthToken;
    this.timeoutMs = configuration.limits.mcpTimeoutMs;
  }

  async upload(options: {
    localMedia: LocalInvoiceMedia;
    inputRevisionId: string;
    signal?: AbortSignal;
  }): Promise<RemoteInvoiceAttachment> {
    try {
      const bytes = await readLocalInvoiceMedia(options.localMedia);
      const blobBytes = Uint8Array.from(bytes);
      const body = new FormData();
      body.set(
        "file",
        new Blob([blobBytes.buffer], { type: options.localMedia.mediaType }),
        "invoice",
      );
      body.set("input_revision_id", options.inputRevisionId);

      const response = await fetch(this.uploadUrl, {
        method: "POST",
        headers: { Authorization: `Bearer ${this.authToken}` },
        body,
        signal: requestSignal(this.timeoutMs, options.signal),
      });
      if (response.status === 401 || response.status === 403) {
        throw new AttachmentIngressError("auth");
      }
      if (!response.ok) {
        throw new AttachmentIngressError("upload");
      }

      const payload = attachmentUploadResponseSchema.parse(
        JSON.parse(await readResponseTextBounded(response)),
      );
      if (payload.media_type !== options.localMedia.mediaType) {
        throw new AttachmentIngressError("invalid_output");
      }

      return {
        attachmentId: payload.attachment_id,
        mediaType: payload.media_type,
        expiresAt: new Date(payload.expires_at),
      };
    } catch (error) {
      classifyAttachmentFailure(error, "upload");
    }
  }

  async delete(
    attachmentId: string,
    signal?: AbortSignal,
  ): Promise<void> {
    try {
      const deleteUrl = new URL(
        encodeURIComponent(attachmentId),
        this.uploadUrl.endsWith("/") ? this.uploadUrl : `${this.uploadUrl}/`,
      );
      const response = await fetch(deleteUrl, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${this.authToken}` },
        signal: requestSignal(this.timeoutMs, signal),
      });
      if (response.status === 404 || response.status === 410) {
        return;
      }
      if (response.status === 401 || response.status === 403) {
        throw new AttachmentIngressError("auth");
      }
      if (!response.ok) {
        throw new AttachmentIngressError("delete");
      }
    } catch (error) {
      classifyAttachmentFailure(error, "delete");
    }
  }
}
