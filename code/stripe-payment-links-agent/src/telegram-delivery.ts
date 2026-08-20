import { Api, GrammyError } from "grammy";
import { renderTelegramRichHtml } from "@cirqle/telegram";

import {
  paymentLinkTurnResultSchema,
  type PaymentLinkTurnResult,
} from "./domain.js";
import { renderPaymentLinkTurnResult } from "./reply-renderer.js";

const MAX_DELIVERY_ATTEMPTS = 3;

export interface PaymentLinkDeliveryInput {
  deliveryId: string;
  chatId: number;
  replyToMessageId: number;
  result: PaymentLinkTurnResult;
}

export interface StripeAgentMessageDeliveryInput {
  deliveryId: string;
  chatId: number;
  replyToMessageId: number;
  body: string;
}

interface DeliveryRecordInput {
  deliveryId: string;
  chatId: number;
  replyToMessageId: number;
  body: string;
}

export type DeliveryReservation =
  | { status: "send"; reservationToken: string }
  | { status: "delivered" }
  | { status: "operator_required" }
  | { status: "rejected" };

export interface PaymentLinkDeliveryStore {
  reserve(input: DeliveryRecordInput): Promise<DeliveryReservation>;
  confirm(
    deliveryId: string,
    reservationToken: string,
    telegramMessageId: number,
  ): Promise<void>;
  release(deliveryId: string, reservationToken: string): Promise<void>;
  markOperatorRequired(
    deliveryId: string,
    reservationToken?: string,
  ): Promise<void>;
  markRejected(deliveryId: string, reservationToken: string): Promise<void>;
}

export interface TelegramPaymentLinkMessagePort {
  send(input: {
    chatId: number;
    replyToMessageId: number;
    body: string;
  }): Promise<number>;
}

export type PaymentLinkDeliveryOutcome =
  | { status: "delivered" }
  | { status: "operator_required" }
  | { status: "rejected" };

export class GrammyTelegramPaymentLinkMessagePort
  implements TelegramPaymentLinkMessagePort
{
  private readonly api: Api;

  constructor(token: string) {
    this.api = new Api(token);
  }

  async send(input: {
    chatId: number;
    replyToMessageId: number;
    body: string;
  }): Promise<number> {
    const message = await this.api.sendRichMessage(
      input.chatId,
      { html: input.body },
      {
        reply_parameters: {
          message_id: input.replyToMessageId,
          allow_sending_without_reply: true,
        },
      },
    );
    return message.message_id;
  }
}

function retryableTelegramFailure(error: Error): boolean {
  return error instanceof GrammyError && error.error_code === 429;
}

async function backoff(attempt: number): Promise<void> {
  await new Promise<void>(resolve => {
    setTimeout(resolve, attempt * 1_000);
  });
}

export class TelegramPaymentLinkDeliveryService {
  constructor(
    private readonly store: PaymentLinkDeliveryStore,
    private readonly telegram: TelegramPaymentLinkMessagePort,
  ) {}

  async deliver(
    input: PaymentLinkDeliveryInput | StripeAgentMessageDeliveryInput,
  ): Promise<PaymentLinkDeliveryOutcome> {
    const record = {
      deliveryId: input.deliveryId,
      chatId: input.chatId,
      replyToMessageId: input.replyToMessageId,
      body:
        "body" in input
          ? input.body
          : renderTelegramRichHtml(
              renderPaymentLinkTurnResult(
                paymentLinkTurnResultSchema.parse(input.result),
              ),
            ),
    };

    for (let attempt = 1; attempt <= MAX_DELIVERY_ATTEMPTS; attempt += 1) {
      const reservation = await this.store.reserve(record);
      if (reservation.status !== "send") return reservation;

      let telegramMessageId: number;
      try {
        telegramMessageId = await this.telegram.send(record);
      } catch (error) {
        if (error instanceof Error && retryableTelegramFailure(error)) {
          await this.store.release(
            record.deliveryId,
            reservation.reservationToken,
          );
          if (attempt < MAX_DELIVERY_ATTEMPTS) {
            await backoff(attempt);
            continue;
          }
          await this.store.markOperatorRequired(record.deliveryId);
          return { status: "operator_required" };
        }
        if (error instanceof GrammyError) {
          await this.store.markRejected(
            record.deliveryId,
            reservation.reservationToken,
          );
          return { status: "rejected" };
        }
        await this.store.markOperatorRequired(
          record.deliveryId,
          reservation.reservationToken,
        );
        return { status: "operator_required" };
      }

      try {
        await this.store.confirm(
          record.deliveryId,
          reservation.reservationToken,
          telegramMessageId,
        );
        return { status: "delivered" };
      } catch {
        await this.store
          .markOperatorRequired(
            record.deliveryId,
            reservation.reservationToken,
          )
          .catch(() => undefined);
        return { status: "operator_required" };
      }
    }

    return { status: "operator_required" };
  }
}
