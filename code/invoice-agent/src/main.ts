import {
  setSensitiveDataLoggingEnabled,
  setTracingDisabled,
} from "@openai/agents";

import {
  InvoiceAgentConfigurationError,
  readInvoiceAgentConfiguration,
} from "./config.js";
import { getSafeErrorName } from "./safe-error-name.js";
import {
  InvoiceRecognitionApplication,
  invoiceResultToTelegramReply,
} from "./invoice-application.js";
import { InvoiceMcpConnections } from "./mcp-clients.js";
import {
  consoleTelegramIngressLogger,
  createInvoiceTelegramBot,
  registerTelegramBotErrorBoundary,
} from "./telegram-bot.js";
import { cleanupStaleInvoiceMedia } from "./telegram-media.js";

async function run(): Promise<void> {
  setTracingDisabled(true);
  setSensitiveDataLoggingEnabled(false);

  const configuration = readInvoiceAgentConfiguration();
  await cleanupStaleInvoiceMedia(configuration.limits.runTimeoutMs);

  const mcpConnections = new InvoiceMcpConnections(configuration);
  await mcpConnections.connectAndPreflight();
  const application = new InvoiceRecognitionApplication(
    configuration,
    mcpConnections,
  );
  const logger = consoleTelegramIngressLogger;
  const bot = createInvoiceTelegramBot({
    token: configuration.telegramBotToken,
    onInboundMessage: async (message) => {
      logger.info("telegram_message_received", {
        updateId: message.updateId,
        chatId: message.chatId,
        messageId: message.messageId,
        kind: message.content.kind,
      });
      return invoiceResultToTelegramReply(await application.handle(message));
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
      await application.shutdown();
      await stopBot;
      await mcpConnections.close();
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
      onStart: (botInfo) => {
        logger.info("telegram_ingress_started", {
          botUsername: botInfo.username,
        });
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
    console.error("Invoice Agent stopped unexpectedly.", {
      errorType: "startup_or_polling_error",
      errorName: getSafeErrorName(error),
    });
  }

  process.exitCode = 1;
}
