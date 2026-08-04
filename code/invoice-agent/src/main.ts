import {
  InvoiceAgentConfigurationError,
  readTelegramBotToken,
} from "./config.js";
import { getSafeErrorName } from "./safe-error-name.js";
import {
  consoleTelegramIngressLogger,
  createInvoiceTelegramBot,
  registerTelegramBotErrorBoundary,
} from "./telegram-bot.js";

async function run(): Promise<void> {
  const logger = consoleTelegramIngressLogger;
  const bot = createInvoiceTelegramBot({
    token: readTelegramBotToken(),
    onInboundMessage: async (message) => {
      logger.info("telegram_message_received", {
        updateId: message.updateId,
        chatId: message.chatId,
        messageId: message.messageId,
        kind: message.content.kind,
      });
    },
  });

  registerTelegramBotErrorBoundary(bot, logger);

  const stop = (signal: NodeJS.Signals): void => {
    logger.info("telegram_ingress_stopping", { signal });
    void bot.stop().catch((error) => {
      logger.error("telegram_bot_stop_failed", {
        errorType: "telegram_stop_failed",
        errorName: getSafeErrorName(error),
      });
    });
  };

  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);

  await bot.start({
    allowed_updates: ["message"],
    onStart: (botInfo) => {
      logger.info("telegram_ingress_started", {
        botUsername: botInfo.username,
      });
    },
  });
}

try {
  await run();
} catch (error) {
  if (error instanceof InvoiceAgentConfigurationError) {
    console.error(error.message);
  } else {
    console.error("Invoice Agent Telegram ingress stopped unexpectedly.", {
      errorType: "startup_or_polling_error",
      errorName: getSafeErrorName(error),
    });
  }

  process.exitCode = 1;
}
