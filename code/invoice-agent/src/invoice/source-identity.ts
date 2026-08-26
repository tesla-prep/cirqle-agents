export interface TelegramInvoiceActorIdentity {
  channel: "telegram";
  updateId: number;
  messageId: number;
  chatId: number;
  actorId: number;
}

export interface McpInvoiceActorIdentity {
  channel: "mcp";
  actorId: string;
  requestId: string;
}

export type InvoiceActorIdentity = TelegramInvoiceActorIdentity;
export type InvoiceSourceIdentity =
  | (TelegramInvoiceActorIdentity & { sentAt: number })
  | McpInvoiceActorIdentity;

export function invoiceCommandActor(identity: InvoiceActorIdentity): {
  updateId: number;
  messageId: number;
  chatId: number;
  actorId: number;
} {
  return {
    updateId: identity.updateId,
    messageId: identity.messageId,
    chatId: identity.chatId,
    actorId: identity.actorId,
  };
}
