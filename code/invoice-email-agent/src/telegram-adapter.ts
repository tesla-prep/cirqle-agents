import { z } from "zod";

import type { TelegramConfiguration } from "./config.js";
import type { TelegramDocument, TelegramProvider } from "./ports.js";

const telegramResponseSchema = z.object({
  ok: z.literal(true),
  result: z.object({ message_id: z.number().int() }).passthrough(),
}).passthrough();
const telegramFileSchema = z.object({
  ok: z.literal(true),
  result: z.object({ file_path: z.string().min(1), file_size: z.number().int().optional() }).passthrough(),
}).passthrough();
const telegramIdentitySchema = z.object({
  ok: z.literal(true),
  result: z.object({ id: z.number().int(), is_bot: z.literal(true) }).passthrough(),
}).passthrough();

class TelegramAdapterError extends Error {
  constructor() {
    super("Telegram adapter is unavailable.");
    this.name = "TelegramAdapterError";
  }
}

export class TelegramAdapter implements TelegramProvider {
  constructor(private readonly configuration: TelegramConfiguration) {}

  async preflight(): Promise<void> {
    telegramIdentitySchema.parse(await this.request("getMe", {}));
  }

  async sendMessage(chatId: number, text: string, replyToMessageId?: number): Promise<{ providerMessageId: string }> {
    const response = telegramResponseSchema.parse(await this.request("sendMessage", {
      chat_id: chatId,
      text,
      ...(replyToMessageId ? { reply_parameters: { message_id: replyToMessageId, allow_sending_without_reply: false } } : {}),
    }));
    return { providerMessageId: String(response.result.message_id) };
  }

  async sendDocument(chatId: number, document: TelegramDocument): Promise<{ providerMessageId: string }> {
    const form = new FormData();
    form.set("chat_id", String(chatId));
    form.set("caption", document.caption);
    form.set("document", new Blob([Uint8Array.from(document.bytes)], {
      type: document.mediaType,
    }), document.fileName);
    const response = telegramResponseSchema.parse(await this.request("sendDocument", form));
    return { providerMessageId: String(response.result.message_id) };
  }

  async downloadFile(fileId: string, maxBytes: number): Promise<Buffer> {
    const file = telegramFileSchema.parse(await this.request("getFile", { file_id: fileId })).result;
    if ((file.file_size ?? 0) > maxBytes) throw new TelegramAdapterError();
    try {
      const response = await fetch(
        `https://api.telegram.org/file/bot${this.configuration.botToken}/${file.file_path}`,
        { signal: AbortSignal.timeout(this.configuration.timeoutMs) },
      );
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        throw new TelegramAdapterError();
      }
      const bytes = Buffer.from(await response.arrayBuffer());
      if (bytes.length > maxBytes) throw new TelegramAdapterError();
      return bytes;
    } catch {
      // The download URL contains the bot token; never surface fetch errors.
      throw new TelegramAdapterError();
    }
  }

  async close(): Promise<void> {
    // Fetch calls are request-scoped.
  }

  private async request(method: string, body: Record<string, unknown> | FormData): Promise<unknown> {
    try {
      const response = await fetch(
        `https://api.telegram.org/bot${this.configuration.botToken}/${method}`,
        {
          method: "POST",
          ...(body instanceof FormData
            ? { body }
            : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
          signal: AbortSignal.timeout(this.configuration.timeoutMs),
        },
      );
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        throw new TelegramAdapterError();
      }
      return await response.json();
    } catch (error) {
      if (error instanceof TelegramAdapterError) throw error;
      throw new TelegramAdapterError();
    }
  }
}
