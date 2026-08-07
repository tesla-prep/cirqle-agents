/**
 * Who a GBrain invoice run belongs to, and what makes one of its requests
 * replayable.
 *
 * GBrain binds a run to the identity that created it and rejects any later
 * command presenting a different one. Keeping that identity separate from the
 * inbound Telegram message is what lets the GBrain client stay unaware of the
 * channel a run arrived on.
 */

/** Identifies the issuer of a clarification or command on an existing run. */
export interface InvoiceActorIdentity {
  channel: "telegram";
  updateId: number;
  messageId: number;
  chatId: number;
  actorId: number;
}

/** The same identity, plus what GBrain records when a run is first created. */
export interface InvoiceSourceIdentity extends InvoiceActorIdentity {
  sentAt: number;
}
