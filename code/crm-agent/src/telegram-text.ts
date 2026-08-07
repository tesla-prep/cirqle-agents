import type { Update } from "grammy/types";

export type TelegramText = {
  chatId: number;
  messageId: number;
  senderUserId?: number;
  text: string;
};

export function normalizeTelegramText(update: Update): TelegramText | undefined {
  const message = update.message;
  if (!message || message.text === undefined) return undefined;
  return {
    chatId: message.chat.id,
    messageId: message.message_id,
    ...(message.from ? { senderUserId: message.from.id } : {}),
    text: message.text,
  };
}
