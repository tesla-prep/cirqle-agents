import { z } from "zod";

import type { TelegramConfiguration } from "./config.js";
import type { TelegramProvider } from "./ports.js";

const telegramResponseSchema = z.object({
  ok: z.literal(true),
  result: z.object({ message_id: z.number().int() }).passthrough(),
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

  async sendMessage(chatId: number, text: string): Promise<{ providerMessageId: string }> {
    const response = telegramResponseSchema.parse(await this.request("sendMessage", {
      chat_id: chatId,
      text,
    }));
    return { providerMessageId: String(response.result.message_id) };
  }

  async close(): Promise<void> {
    // Fetch calls are request-scoped.
  }

  private async request(method: string, body: Record<string, unknown>): Promise<unknown> {
    try {
      const response = await fetch(
        `https://api.telegram.org/bot${this.configuration.botToken}/${method}`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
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
