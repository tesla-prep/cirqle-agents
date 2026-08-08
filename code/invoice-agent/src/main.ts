import {
  setSensitiveDataLoggingEnabled,
  setTracingDisabled,
} from "@openai/agents";
import { connectTemporalClient } from "@cirqle/orchestration";

import {
  InvoiceAgentConfigurationError,
  readInvoiceIngressConfiguration,
} from "./config.js";
import { InvoiceIngressClient } from "./invoice/ingress-client.js";
import { createInvoiceConversationAgent } from "./invoice-conversation-agent.js";
import { InvoiceConversationRuntime } from "./invoice-conversation-runtime.js";
import {
  InvoiceIngressApplication,
  invoiceIngressResultToTelegramReply,
} from "./invoice-ingress-application.js";
import { getSafeErrorName } from "./safe-error-name.js";
import {
  consoleTelegramIngressLogger,
  createInvoiceTelegramBot,
  registerTelegramBotErrorBoundary,
} from "./telegram-bot.js";
import { cleanupStaleInvoiceMedia } from "./telegram-media.js";
import { InvoiceTemporalClient } from "./invoice/workflow-client.js";

async function run(): Promise<void> {
  setTracingDisabled(true);
  setSensitiveDataLoggingEnabled(false);

  const configuration = readInvoiceIngressConfiguration();
  await cleanupStaleInvoiceMedia(60 * 60 * 1_000);
  const temporalConnection = await connectTemporalClient(
    configuration.temporal,
  );
  const invoiceApi = new InvoiceIngressClient(configuration.invoiceApi);
  await invoiceApi.preflight();
  const conversation = new InvoiceConversationRuntime(
    configuration,
    createInvoiceConversationAgent(configuration.gbrainModelName),
  );
  const application = new InvoiceIngressApplication(
    configuration,
    invoiceApi,
    new InvoiceTemporalClient(temporalConnection.client, configuration.temporal),
    conversation,
  );
  const logger = consoleTelegramIngressLogger;
  const bot = createInvoiceTelegramBot({
    token: configuration.telegramBotToken,
    modelName: configuration.gbrainModelName,
    onInboundMessage: async (message) => {
      logger.info("telegram_message_received", { kind: message.content.kind });
      return invoiceIngressResultToTelegramReply(
        await application.handle(message),
        configuration.gbrainModelName,
      );
    },
  });

  registerTelegramBotErrorBoundary(bot, logger);

  let shutdownPromise: Promise<void> | undefined;
  const shutdown = (signal?: NodeJS.Signals): Promise<void> => {
    shutdownPromise ??= (async () => {
      if (signal) {
        logger.info("telegram_ingress_stopping", { signal });
      }
      const stopBot = bot.stop().catch((error) => {
        logger.error("telegram_bot_stop_failed", {
          errorType: "telegram_stop_failed",
          errorName: getSafeErrorName(error),
        });
      });
      await stopBot;
      await conversation.close();
      await temporalConnection.close();
    })();
    return shutdownPromise;
  };

  process.once("SIGINT", (signal) => {
    void shutdown(signal);
  });
  process.once("SIGTERM", (signal) => {
    void shutdown(signal);
  });

  try {
    await bot.start({
      allowed_updates: ["message"],
      onStart: () => {
        logger.info("telegram_ingress_started", {});
      },
    });
  } finally {
    await shutdown();
  }
}

try {
  await run();
} catch (error) {
  if (error instanceof InvoiceAgentConfigurationError) {
    console.error(error.message);
  } else {
    console.error("Invoice ingress stopped unexpectedly.", {
      errorType: "startup_or_polling_error",
      errorName: getSafeErrorName(error),
    });
  }
  process.exitCode = 1;
}
