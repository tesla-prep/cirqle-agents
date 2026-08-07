/**
 * Who a GBrain invoice run belongs to, and what makes one of its requests
 * replayable.
 *
 * GBrain binds a run to the identity that created it and rejects any later
 * command presenting a different one. Telegram derives that identity from the
 * chat and the sender. An MCP caller has neither, so its OAuth client is both
 * the conversation and the actor, and it supplies its own request ID.
 */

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

/** Identifies the issuer of a clarification or command on an existing run. */
export type InvoiceActorIdentity =
  | TelegramInvoiceActorIdentity
  | McpInvoiceActorIdentity;

/** The same identity, plus what GBrain records when a run is first created. */
export type InvoiceSourceIdentity =
  | (TelegramInvoiceActorIdentity & { sentAt: number })
  | McpInvoiceActorIdentity;

/** Ownership alone, without the per-request key a read does not need. */
export type InvoiceRunOwner =
  | { channel: "mcp"; actorId: string }
  | { channel: "telegram"; chatId: number; actorId: number };

/**
 * The clarification and command endpoints predate the `channel` field, so a
 * Telegram body omits it and GBrain infers it. Any other channel has to say so.
 */
export function invoiceCommandActor(
  identity: InvoiceActorIdentity,
):
  | { channel: "mcp"; actorId: string; requestId: string }
  | {
      updateId: number;
      messageId: number;
      chatId: number;
      actorId: number;
    } {
  return identity.channel === "mcp"
    ? {
        channel: "mcp",
        actorId: identity.actorId,
        requestId: identity.requestId,
      }
    : {
        updateId: identity.updateId,
        messageId: identity.messageId,
        chatId: identity.chatId,
        actorId: identity.actorId,
      };
}
