import {
  setSensitiveDataLoggingEnabled,
  setTracingDisabled,
} from "@openai/agents";

import {
  InvoiceAgentConfigurationError,
  readInvoiceIngressConfiguration,
} from "./config.js";
import { InvoiceIngressSnapshotClient } from "./invoice-snapshots/invoice-ingress-snapshot-client.js";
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
import { InvoiceTemporalClient } from "./temporal/invoice-client.js";
import { connectInvoiceTemporalClient } from "./temporal/connection.js";

async function run(): Promise<void> {
  setTracingDisabled(true);
  setSensitiveDataLoggingEnabled(false);

  const configuration = readInvoiceIngressConfiguration();
  await cleanupStaleInvoiceMedia(60 * 60 * 1_000);
  const temporalConnection = await connectInvoiceTemporalClient(
    configuration.temporal,
  );
  const snapshot = new InvoiceIngressSnapshotClient(configuration.snapshot);
  await snapshot.preflight();
  const application = new InvoiceIngressApplication(
    configuration,
    snapshot,
    new InvoiceTemporalClient(temporalConnection.client, configuration.temporal),
  );
  const logger = consoleTelegramIngressLogger;
  const bot = createInvoiceTelegramBot({
    token: configuration.telegramBotToken,
    onInboundMessage: async (message) => {
      logger.info("telegram_message_received", { kind: message.content.kind });
      return invoiceIngressResultToTelegramReply(await application.handle(message));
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
