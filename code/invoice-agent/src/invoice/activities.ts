import { ApplicationFailure } from "@temporalio/common";
import { Bot, GrammyError } from "grammy";
import {
  renderTelegramAgentRunFooter,
  renderTelegramRichHtml,
  splitTelegramRichHtml,
} from "@cirqle/telegram";

import type { InvoiceAgentRuntime } from "../invoice-agent.js";
import { InvoiceHttpError } from "./http-client.js";
import type { InvoiceWorkerClient } from "./worker-client.js";
import type { InvoiceWorkflowActivities } from "./workflow-contracts.js";

interface InvoiceActivityDependencies {
  invoiceApi: InvoiceWorkerClient;
  runtime: InvoiceAgentRuntime;
  telegramBot: Bot;
  modelName: string;
}

function invoiceApiFailure(error: InvoiceHttpError): ApplicationFailure {
  switch (error.code) {
    case "auth":
      return ApplicationFailure.nonRetryable(
        "Invoice API authorization failed.",
        "invoice_api_auth",
      );
    case "contract":
      return ApplicationFailure.nonRetryable(
        "Invoice API contract failed.",
        "invoice_api_contract",
      );
    case "invalid_input":
    case "not_found":
    case "conflict":
      return ApplicationFailure.nonRetryable(
        "Invoice API input was rejected.",
        "invoice_api_invalid_input",
      );
    case "timeout":
    case "unavailable":
      return ApplicationFailure.retryable(
        "Invoice API is unavailable.",
        "invoice_api_unavailable",
      );
  }
}

async function persistInvoiceApiOutcome<T>(
  operation: () => Promise<T>,
  failureMessage: string,
): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    throw error instanceof InvoiceHttpError
      ? invoiceApiFailure(error)
      : ApplicationFailure.retryable(
          failureMessage,
          "invoice_api_unavailable",
        );
  }
}

async function persistSideEffectOutcome<T>(
  operation: () => Promise<T>,
  failureMessage: string,
): Promise<T> {
  try {
    return await operation();
  } catch {
    throw ApplicationFailure.nonRetryable(
      failureMessage,
      "delivery_ambiguous",
    );
  }
}

export function createInvoiceActivities(
  dependencies: InvoiceActivityDependencies,
): InvoiceWorkflowActivities {
  return {
    async processInvoiceTurn(input) {
      try {
        const sourceIdentity = input.turn.channel === "telegram"
          ? {
              channel: "telegram" as const,
              updateId: input.turn.updateId,
              messageId: input.turn.messageId,
              chatId: input.turn.chatId,
              actorId: input.turn.senderUserId,
              sentAt: input.turn.sentAt,
            }
          : {
              channel: "mcp" as const,
              actorId: input.turn.actorId,
              requestId: input.turn.requestId,
            };
        return await dependencies.runtime.run({
          sourceIdentity,
          ...(input.invoiceReference
            ? { invoiceReference: input.invoiceReference }
            : {}),
          currentMessage: input.turn.text,
          conversation: input.conversation,
        });
      } catch (error) {
        console.error("invoice_turn_failed", {
          errorName: error instanceof Error ? error.name : "UnknownError",
        });
        return {
          message:
            "I could not process this turn because a dependency is unavailable. Please try again.",
          workedMs: 0,
          outcome: "active",
        };
      }
    },

    async deliverInvoiceConversationMessage(input) {
      const rendered =
        renderTelegramRichHtml(input.result.message) +
        renderTelegramAgentRunFooter(
          dependencies.modelName,
          input.result.workedMs,
        );
      for (const html of splitTelegramRichHtml(rendered)) {
        await dependencies.telegramBot.api.sendRichMessage(input.chatId, {
          html,
        });
      }
    },

    async recordInvoiceRunState(input) {
      await persistInvoiceApiOutcome(
        async () => await dependencies.invoiceApi.recordRunState(input),
        "Run state could not be recorded.",
      );
    },

    async deliverInvoiceMessage(input) {
      const reservation = await persistInvoiceApiOutcome(
        async () =>
          await dependencies.invoiceApi.reserveDelivery({
            runId: input.runId,
            deliveryId: input.deliveryId,
          }),
        "Delivery could not be reserved.",
      );
      if (reservation.status === "confirmed") return { status: "delivered" };
      if (reservation.status === "operator_required") {
        return { status: "operator_required" };
      }

      try {
        const message = await dependencies.telegramBot.api.sendRichMessage(
          reservation.telegramChatId,
          {
            html:
              renderTelegramRichHtml(reservation.text) +
              renderTelegramAgentRunFooter(
                dependencies.modelName,
                input.workedMs,
              ),
          },
        );
        await persistInvoiceApiOutcome(
          async () =>
            await dependencies.invoiceApi.confirmDelivery({
              runId: input.runId,
              deliveryId: input.deliveryId,
              reservationToken: reservation.reservationToken,
              telegramMessageId: message.message_id,
            }),
          "Delivery confirmation could not be recorded.",
        );
        return { status: "delivered" };
      } catch (error) {
        if (error instanceof GrammyError) {
          await persistSideEffectOutcome(
            async () =>
              await dependencies.invoiceApi.markDeliveryRejected({
                runId: input.runId,
                deliveryId: input.deliveryId,
                reservationToken: reservation.reservationToken,
              }),
            "Rejected delivery could not be recorded.",
          );
          return { status: "operator_required" };
        }
        await persistSideEffectOutcome(
          async () =>
            await dependencies.invoiceApi.markDeliveryAmbiguous({
              runId: input.runId,
              deliveryId: input.deliveryId,
              reservationToken: reservation.reservationToken,
            }),
          "Ambiguous delivery could not be recorded.",
        );
        return { status: "operator_required" };
      }
    },

    async finalizeInvoiceRun(input) {
      return await persistInvoiceApiOutcome(
        async () => await dependencies.invoiceApi.finalizeRun(input),
        "Invoice run could not be finalized.",
      );
    },
  };
}
