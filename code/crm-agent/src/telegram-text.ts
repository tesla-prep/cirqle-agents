import type { Update } from "grammy/types";

export type TelegramText = {
  chatId: number;
  chatType: "private" | "group" | "supergroup" | "channel";
  messageId: number;
  senderUserId?: number;
  text: string;
  replyToMessageId?: number;
};

export function normalizeTelegramText(update: Update): TelegramText | undefined {
  const message = update.message;
  if (!message || message.text === undefined) return undefined;
  return {
    chatId: message.chat.id,
    chatType: message.chat.type,
    messageId: message.message_id,
    ...(message.from ? { senderUserId: message.from.id } : {}),
    text: message.text,
    ...(message.reply_to_message
      ? { replyToMessageId: message.reply_to_message.message_id }
      : {}),
  };
}
