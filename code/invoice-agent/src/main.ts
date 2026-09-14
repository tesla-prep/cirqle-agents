import type { Server } from "node:http";

import { connectTemporalClient } from "@cirqle/orchestration";

import {
  InvoiceAgentConfigurationError,
  readInvoiceIngressConfiguration,
} from "./config.js";
import { InvoiceIngressClient } from "./invoice/ingress-client.js";
import {
  InvoiceIngressApplication,
  invoiceIngressResultToTelegramReply,
} from "./invoice-ingress-application.js";
import { InvoiceMcpApplication } from "./invoice-mcp-application.js";
import { createInvoiceInboundMcpHttpServer } from "./inbound-mcp-server.js";
import { getSafeErrorName } from "./safe-error-name.js";
import {
  consoleTelegramIngressLogger,
  createInvoiceTelegramBot,
  registerTelegramBotErrorBoundary,
} from "./telegram-bot.js";
import { cleanupStaleInvoiceMedia } from "./telegram-media.js";
import { InvoiceTemporalClient } from "./invoice/workflow-client.js";
import { createJeffApplication } from "./jeff/client.js";

async function listen(
  server: Server,
  host: string,
  port: number,
): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, resolve);
  });
}

async function run(): Promise<void> {
  const configuration = readInvoiceIngressConfiguration();
  await cleanupStaleInvoiceMedia(60 * 60 * 1_000);
  const temporalConnection = await connectTemporalClient(
    configuration.temporal,
  );
  const invoiceApi = new InvoiceIngressClient(configuration.invoiceApi);
  await invoiceApi.preflight();
  const temporal = new InvoiceTemporalClient(
    temporalConnection.client,
    configuration.temporal,
  );
  const application = new InvoiceIngressApplication(
    configuration,
    invoiceApi,
    temporal,
  );
  const mcpApplication = new InvoiceMcpApplication(
    configuration,
    invoiceApi,
    temporal,
  );
  const inboundMcpServer = createInvoiceInboundMcpHttpServer(
    configuration,
    mcpApplication,
    undefined,
    createJeffApplication(configuration, temporalConnection.client),
  );
  const logger = consoleTelegramIngressLogger;
  const bot = createInvoiceTelegramBot({
    token: configuration.telegramBotToken,
    modelName: configuration.gbrainModelName,
    onInboundMessage: async (message, beforeDelivery) => {
      logger.info("telegram_message_received", { kind: message.content.kind });
      return invoiceIngressResultToTelegramReply(
        await application.handle(message, beforeDelivery),
      );
    },
  });

  registerTelegramBotErrorBoundary(bot, logger);

  let inboundMcpListening = false;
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
      if (inboundMcpListening) {
        await new Promise<void>((resolve) => {
          inboundMcpServer.close(() => resolve());
        });
      }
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
    await listen(
      inboundMcpServer,
      configuration.mcp.host,
      configuration.mcp.port,
    );
    inboundMcpListening = true;
    logger.info("invoice_agent_mcp_started", {
      host: configuration.mcp.host,
      port: configuration.mcp.port,
      path: "/mcp",
    });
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
