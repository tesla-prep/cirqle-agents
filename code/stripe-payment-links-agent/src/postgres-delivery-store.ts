import { randomUUID } from "node:crypto";

import {
  parsePostgresSafeInteger,
  PostgresStripeAgentDatabase,
  PostgresStripeAgentDatabaseError,
} from "./postgres-database.js";
import type {
  DeliveryReservation,
  PaymentLinkDeliveryStore,
} from "./telegram-delivery.js";

interface DeliveryRow {
  chat_id: string;
  reply_to_message_id: string;
  body: string;
  status: "pending" | "sending" | "delivered" | "operator_required" | "rejected";
}

type DeliveryTerminalStatus = "delivered" | "operator_required" | "rejected";

export class PostgresPaymentLinkDeliveryStore
  implements PaymentLinkDeliveryStore
{
  constructor(private readonly database: PostgresStripeAgentDatabase) {}

  async reserve(input: {
    deliveryId: string;
    chatId: number;
    replyToMessageId: number;
    body: string;
  }): Promise<DeliveryReservation> {
    return await this.database.withAdvisoryLock(
      `stripe-payment-link-delivery:${input.deliveryId}`,
      async () => {
        await this.database.query(
          `INSERT INTO stripe_payment_link_deliveries (
             delivery_id, chat_id, reply_to_message_id, body, status
           ) VALUES ($1, $2, $3, $4, 'pending')
           ON CONFLICT DO NOTHING`,
          [input.deliveryId, input.chatId, input.replyToMessageId, input.body],
        );
        const row = await this.load(input.deliveryId);
        if (
          parsePostgresSafeInteger(row.chat_id) !== input.chatId ||
          parsePostgresSafeInteger(row.reply_to_message_id) !==
            input.replyToMessageId ||
          row.body !== input.body
        ) {
          throw new PostgresStripeAgentDatabaseError();
        }
        if (row.status === "delivered") return { status: "delivered" };
        if (row.status === "operator_required") {
          return { status: "operator_required" };
        }
        if (row.status === "rejected") return { status: "rejected" };
        if (row.status === "sending") {
          await this.setSendingTerminal(
            input.deliveryId,
            "operator_required",
          );
          return { status: "operator_required" };
        }

        const reservationToken = randomUUID();
        const result = await this.database.query(
          `UPDATE stripe_payment_link_deliveries
              SET status = 'sending', reservation_token = $2, updated_at = now()
            WHERE delivery_id = $1 AND status = 'pending'`,
          [input.deliveryId, reservationToken],
        );
        if (result.rowCount !== 1) {
          throw new PostgresStripeAgentDatabaseError();
        }
        return { status: "send", reservationToken };
      },
    );
  }

  async confirm(
    deliveryId: string,
    reservationToken: string,
    telegramMessageId: number,
  ): Promise<void> {
    const result = await this.database.query(
      `UPDATE stripe_payment_link_deliveries
          SET status = 'delivered', telegram_message_id = $3, updated_at = now()
        WHERE delivery_id = $1 AND status = 'sending' AND reservation_token = $2`,
      [deliveryId, reservationToken, telegramMessageId],
    );
    await this.requireTransition(result.rowCount, deliveryId, "delivered");
  }

  async release(deliveryId: string, reservationToken: string): Promise<void> {
    const result = await this.database.query(
      `UPDATE stripe_payment_link_deliveries
          SET status = 'pending', reservation_token = NULL, updated_at = now()
        WHERE delivery_id = $1 AND status = 'sending' AND reservation_token = $2`,
      [deliveryId, reservationToken],
    );
    if (result.rowCount !== 1) throw new PostgresStripeAgentDatabaseError();
  }

  async markOperatorRequired(
    deliveryId: string,
    reservationToken?: string,
  ): Promise<void> {
    await this.markTerminal(deliveryId, "operator_required", reservationToken);
  }

  async markRejected(
    deliveryId: string,
    reservationToken: string,
  ): Promise<void> {
    await this.markTerminal(deliveryId, "rejected", reservationToken);
  }

  private async markTerminal(
    deliveryId: string,
    status: Exclude<DeliveryTerminalStatus, "delivered">,
    reservationToken?: string,
  ): Promise<void> {
    const result = reservationToken
      ? await this.database.query(
          `UPDATE stripe_payment_link_deliveries
              SET status = $3, updated_at = now()
            WHERE delivery_id = $1 AND status = 'sending' AND reservation_token = $2`,
          [deliveryId, reservationToken, status],
        )
      : await this.database.query(
          `UPDATE stripe_payment_link_deliveries
              SET status = $2, updated_at = now()
            WHERE delivery_id = $1 AND status = 'pending'`,
          [deliveryId, status],
        );
    await this.requireTransition(result.rowCount, deliveryId, status);
  }

  private async setSendingTerminal(
    deliveryId: string,
    status: Exclude<DeliveryTerminalStatus, "delivered">,
  ): Promise<void> {
    const result = await this.database.query(
      `UPDATE stripe_payment_link_deliveries
          SET status = $2, updated_at = now()
        WHERE delivery_id = $1 AND status = 'sending'`,
      [deliveryId, status],
    );
    if (result.rowCount !== 1) throw new PostgresStripeAgentDatabaseError();
  }

  private async requireTransition(
    rowCount: number | null,
    deliveryId: string,
    expectedStatus: DeliveryTerminalStatus,
  ): Promise<void> {
    if (rowCount === 1) return;
    const row = await this.load(deliveryId);
    if (row.status !== expectedStatus) {
      throw new PostgresStripeAgentDatabaseError();
    }
  }

  private async load(deliveryId: string): Promise<DeliveryRow> {
    const result = await this.database.query<DeliveryRow>(
      `SELECT chat_id, reply_to_message_id, body, status
         FROM stripe_payment_link_deliveries
        WHERE delivery_id = $1`,
      [deliveryId],
    );
    const row = result.rows[0];
    if (!row) throw new PostgresStripeAgentDatabaseError();
    return row;
  }
}
