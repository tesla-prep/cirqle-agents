import type { OAuth2Client } from "google-auth-library";
import { z } from "zod";

import type { GmailConfiguration } from "./config.js";
import { createGmailAuthentication } from "./gmail-authentication.js";
import type {
  EmailMessage,
  EmailNewMessage,
  EmailProvider,
  EmailReply,
} from "./ports.js";

const gmailProfileSchema = z.object({
  emailAddress: z.email(),
  historyId: z.string().min(1),
}).passthrough();

const gmailWatchSchema = z.object({
  historyId: z.string().min(1),
  expiration: z.string().min(1),
}).passthrough();
const gmailMessageListSchema = z.object({
  messages: z.array(z.object({ id: z.string().min(1) }).passthrough()).max(100).optional(),
  nextPageToken: z.string().min(1).optional(),
}).passthrough();
const gmailBodySchema = z.object({
  attachmentId: z.string().min(1).optional(),
  data: z.string().optional(),
  size: z.number().int().nonnegative().optional(),
}).passthrough();
type GmailPart = {
  mimeType?: string | undefined;
  filename?: string | undefined;
  headers?: Array<{
    name?: string | undefined;
    value?: string | undefined;
  }> | undefined;
  body?: z.infer<typeof gmailBodySchema> | undefined;
  parts?: GmailPart[] | undefined;
};
const gmailPartSchema: z.ZodType<GmailPart> = z.lazy(() => z.object({
  mimeType: z.string().optional(),
  filename: z.string().optional(),
  headers: z.array(z.object({ name: z.string().optional(), value: z.string().optional() }).passthrough()).optional(),
  body: gmailBodySchema.optional(),
  parts: z.array(gmailPartSchema).optional(),
}).passthrough());
const gmailMessageSchema = z.object({
  id: z.string().min(1),
  threadId: z.string().min(1),
  historyId: z.string().min(1),
  internalDate: z.string().regex(/^\d+$/),
  snippet: z.string().max(10_000).default(""),
  payload: gmailPartSchema,
}).passthrough();
const gmailAttachmentSchema = z.object({
  data: z.string().min(1),
  size: z.number().int().positive().optional(),
}).passthrough();
const gmailSendSchema = z.object({
  id: z.string().min(1),
  threadId: z.string().min(1),
}).passthrough();

function decodeBase64Url(value: string): Buffer {
  if (!/^[A-Za-z0-9_-]*={0,2}$/.test(value)) throw new GmailAdapterError();
  return Buffer.from(value.replace(/-/g, "+").replace(/_/g, "/"), "base64");
}

function encodeBase64Url(value: string): string {
  return Buffer.from(value, "utf8").toString("base64url");
}

function header(part: GmailPart, name: string): string | undefined {
  return part.headers?.find(item => item.name?.toLowerCase() === name.toLowerCase())?.value?.trim();
}

function emailAddress(value: string | undefined): string {
  const candidate = /<([^<>]+)>/.exec(value ?? "")?.[1] ?? value ?? "";
  return z.email().parse(candidate.trim().toLowerCase());
}

function safeHeader(value: string): string {
  if (/[\r\n]/.test(value)) throw new GmailAdapterError();
  return value;
}

function encodedSubject(value: string): string {
  const safe = safeHeader(value);
  return /^[\x20-\x7e]*$/.test(safe)
    ? safe
    : `=?UTF-8?B?${Buffer.from(safe, "utf8").toString("base64")}?=`;
}

function walkParts(root: GmailPart): GmailPart[] {
  const parts: GmailPart[] = [];
  const visit = (part: GmailPart): void => {
    parts.push(part);
    for (const child of part.parts ?? []) visit(child);
  };
  visit(root);
  return parts;
}

function htmlToText(value: string): string {
  return value
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
    .replace(/<(?:br|\/p|\/div|\/li)\b[^>]*>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

class GmailAdapterError extends Error {
  constructor() {
    super("Gmail adapter is unavailable.");
    this.name = "GmailAdapterError";
  }
}

export class GmailAdapter implements EmailProvider {
  private readonly oauth: OAuth2Client;

  constructor(private readonly configuration: GmailConfiguration) {
    this.oauth = createGmailAuthentication(configuration);
  }

  async preflight(): Promise<void> {
    try {
      const response = await this.authorizedFetch(
        `/gmail/v1/users/${encodeURIComponent(this.configuration.userId)}/profile`,
      );
      const profile = gmailProfileSchema.parse(await this.boundedJson(response, 16 * 1024));
      if (profile.emailAddress.toLowerCase() !== this.configuration.mailboxAddress) {
        throw new GmailAdapterError();
      }
    } catch (error) {
      if (error instanceof GmailAdapterError) throw error;
      throw new GmailAdapterError();
    }
  }

  async ensureWatch(): Promise<{ historyId: string; expiration: string }> {
    try {
      if (this.configuration.intake.mode !== "push") throw new GmailAdapterError();
      const response = await this.authorizedFetch(
        `/gmail/v1/users/${encodeURIComponent(this.configuration.userId)}/watch`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            topicName: this.configuration.intake.topic,
            labelIds: ["INBOX"],
            labelFilterBehavior: "include",
          }),
        },
      );
      return gmailWatchSchema.parse(await this.boundedJson(response, 16 * 1024));
    } catch (error) {
      if (error instanceof GmailAdapterError) throw error;
      throw new GmailAdapterError();
    }
  }

  async listRecentMessageIds(): Promise<readonly string[]> {
    try {
      const messageIds: string[] = [];
      let pageToken: string | undefined;
      for (let page = 0; page < 10; page += 1) {
        const query = new URLSearchParams({
          q: `in:inbox newer_than:7d -from:${this.configuration.mailboxAddress}`,
          maxResults: "100",
          ...(pageToken ? { pageToken } : {}),
        });
        const response = await this.authorizedFetch(
          `/gmail/v1/users/${encodeURIComponent(this.configuration.userId)}/messages?${query}`,
        );
        const list = gmailMessageListSchema.parse(
          await this.boundedJson(response, 128 * 1024),
        );
        messageIds.push(...(list.messages ?? []).map(message => message.id));
        pageToken = list.nextPageToken;
        if (!pageToken) break;
      }
      // Gmail lists recent matches newest-first in normal operation. Process the
      // bounded recovery window oldest-first so a cold-start reply cannot race
      // ahead of the invoice message that establishes its thread binding.
      return [...new Set(messageIds)].reverse();
    } catch (error) {
      if (error instanceof GmailAdapterError) throw error;
      throw new GmailAdapterError();
    }
  }

  async loadMessage(messageId: string): Promise<EmailMessage> {
    try {
      const query = new URLSearchParams({ format: "full" });
      const message = await this.loadRawMessage(messageId, query);
      const parts = walkParts(message.payload);
      const readTextParts = async (mimeType: "text/plain" | "text/html"): Promise<string> => {
        const values: string[] = [];
        for (const part of parts) {
          if (part.mimeType?.toLowerCase() !== mimeType || part.filename) continue;
          if (part.body?.data) {
            values.push(decodeBase64Url(part.body.data).toString("utf8"));
          } else if (part.body?.attachmentId) {
            values.push((await this.loadAttachmentBytes(
              messageId,
              part.body.attachmentId,
              this.configuration.maxMessageBytes,
            )).toString("utf8"));
          }
        }
        return values.join("\n").trim();
      };
      const plainText = await readTextParts("text/plain");
      const htmlText = plainText ? "" : htmlToText(await readTextParts("text/html"));
      const normalizedText = plainText || htmlText || message.snippet.trim();
      const attachments = parts.flatMap((part, index) => {
        const attachmentId = part.body?.attachmentId
          ?? (part.body?.data ? `inline:${index}` : undefined);
        const fileName = part.filename?.trim();
        if (!attachmentId || !fileName) return [];
        return [{
          attachmentId,
          fileName: fileName.slice(0, 500),
          mediaType: (part.mimeType ?? "application/octet-stream").toLowerCase(),
          size: part.body?.size ?? 0,
        }];
      });
      return {
        messageId: message.id,
        threadId: message.threadId,
        historyId: message.historyId,
        internetMessageId: safeHeader(header(message.payload, "message-id") ?? `<gmail-${message.id}>`),
        ...(header(message.payload, "in-reply-to")
          ? { inReplyToInternetMessageId: safeHeader(header(message.payload, "in-reply-to") ?? "") }
          : {}),
        sender: emailAddress(header(message.payload, "from")),
        ...(header(message.payload, "reply-to")
          ? { replyTo: emailAddress(header(message.payload, "reply-to")) }
          : {}),
        subject: (header(message.payload, "subject") ?? "Invoice").slice(0, 1_000),
        sentAt: new Date(Number(message.internalDate)).toISOString(),
        plainText: normalizedText.slice(0, 100_000),
        attachments,
      };
    } catch (error) {
      if (error instanceof GmailAdapterError) throw error;
      throw new GmailAdapterError();
    }
  }

  async loadAttachment(messageId: string, attachmentId: string): Promise<Buffer> {
    try {
      if (attachmentId.startsWith("inline:")) {
        const index = Number(attachmentId.slice("inline:".length));
        if (!Number.isInteger(index) || index < 0) throw new GmailAdapterError();
        const message = await this.loadRawMessage(
          messageId,
          new URLSearchParams({ format: "full" }),
        );
        const part = walkParts(message.payload)[index];
        if (!part?.filename || !part.body?.data) throw new GmailAdapterError();
        const bytes = decodeBase64Url(part.body.data);
        if (bytes.length === 0 || bytes.length > this.configuration.maxAttachmentBytes) {
          throw new GmailAdapterError();
        }
        return bytes;
      }
      return await this.loadAttachmentBytes(
        messageId,
        attachmentId,
        this.configuration.maxAttachmentBytes,
      );
    } catch (error) {
      if (error instanceof GmailAdapterError) throw error;
      throw new GmailAdapterError();
    }
  }

  async sendReply(reply: EmailReply): Promise<{ providerMessageId: string }> {
    try {
      const recipient = emailAddress(reply.recipient);
      const internetMessageId = safeHeader(reply.inReplyToInternetMessageId);
      const raw = [
        `To: ${recipient}`,
        `Subject: ${encodedSubject(reply.subject)}`,
        `In-Reply-To: ${internetMessageId}`,
        `References: ${internetMessageId}`,
        "MIME-Version: 1.0",
        "Content-Type: text/plain; charset=UTF-8",
        "Content-Transfer-Encoding: 8bit",
        "",
        reply.plainText.replace(/\r?\n/g, "\r\n"),
      ].join("\r\n");
      const response = await this.authorizedFetch(
        `/gmail/v1/users/${encodeURIComponent(this.configuration.userId)}/messages/send`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ raw: encodeBase64Url(raw), threadId: reply.threadId }),
        },
      );
      const sent = gmailSendSchema.parse(await this.boundedJson(response, 64 * 1024));
      return { providerMessageId: sent.id };
    } catch (error) {
      if (error instanceof GmailAdapterError) throw error;
      throw new GmailAdapterError();
    }
  }

  async sendMessage(message: EmailNewMessage): Promise<{
    providerMessageId: string;
    threadId: string;
  }> {
    try {
      const recipient = emailAddress(message.recipient);
      const raw = [
        `To: ${recipient}`,
        `Subject: ${encodedSubject(message.subject)}`,
        "MIME-Version: 1.0",
        "Content-Type: text/plain; charset=UTF-8",
        "Content-Transfer-Encoding: 8bit",
        "",
        message.plainText.replace(/\r?\n/g, "\r\n"),
      ].join("\r\n");
      const response = await this.authorizedFetch(
        `/gmail/v1/users/${encodeURIComponent(this.configuration.userId)}/messages/send`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ raw: encodeBase64Url(raw) }),
        },
      );
      const sent = gmailSendSchema.parse(await this.boundedJson(response, 64 * 1024));
      return { providerMessageId: sent.id, threadId: sent.threadId };
    } catch (error) {
      if (error instanceof GmailAdapterError) throw error;
      throw new GmailAdapterError();
    }
  }

  async close(): Promise<void> {
    // OAuth2Client owns no persistent socket or timer.
  }

  private async authorizedFetch(path: string, init: RequestInit = {}): Promise<Response> {
    const token = await this.oauth.getAccessToken();
    if (!token.token) throw new GmailAdapterError();
    const response = await fetch(new URL(path, "https://gmail.googleapis.com"), {
      ...init,
      headers: {
        ...Object.fromEntries(new Headers(init.headers).entries()),
        authorization: `Bearer ${token.token}`,
      },
      signal: AbortSignal.timeout(this.configuration.timeoutMs),
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new GmailAdapterError();
    }
    return response;
  }

  private async loadRawMessage(
    messageId: string,
    query: URLSearchParams,
  ): Promise<z.infer<typeof gmailMessageSchema>> {
    const response = await this.authorizedFetch(
      `/gmail/v1/users/${encodeURIComponent(this.configuration.userId)}/messages/${encodeURIComponent(messageId)}?${query}`,
    );
    return gmailMessageSchema.parse(
      await this.boundedJson(response, 2 * this.configuration.maxMessageBytes),
    );
  }

  private async loadAttachmentBytes(
    messageId: string,
    attachmentId: string,
    maxBytes: number,
  ): Promise<Buffer> {
    const response = await this.authorizedFetch(
      `/gmail/v1/users/${encodeURIComponent(this.configuration.userId)}/messages/${encodeURIComponent(messageId)}/attachments/${encodeURIComponent(attachmentId)}`,
    );
    const attachment = gmailAttachmentSchema.parse(
      await this.boundedJson(response, 2 * maxBytes),
    );
    const bytes = decodeBase64Url(attachment.data);
    if (
      (attachment.size !== undefined && attachment.size !== bytes.length)
      || bytes.length === 0
      || bytes.length > maxBytes
    ) throw new GmailAdapterError();
    return bytes;
  }

  private async boundedJson(response: Response, maxBytes: number): Promise<unknown> {
    if (!response.body) throw new GmailAdapterError();
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      size += chunk.value.length;
      if (size > maxBytes) {
        await reader.cancel();
        throw new GmailAdapterError();
      }
      chunks.push(chunk.value);
    }
    try {
      return JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      throw new GmailAdapterError();
    }
  }
}
