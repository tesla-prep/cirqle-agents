import type { Server } from "node:http";

import { connectTemporalClient } from "@cirqle/orchestration";

import { StripePaymentLinksApplication } from "./application.js";
import {
  readStripePaymentLinksIngressConfiguration,
  StripePaymentLinksConfigurationError,
} from "./config.js";
import { createStripeInboundMcpHttpServer } from "./inbound-mcp-server.js";
import {
  createStripePaymentLinksTelegramBot,
  registerStripePaymentLinksTelegramErrorBoundary,
} from "./telegram-bot.js";
import { StripePaymentLinksTemporalClient } from "./temporal/client.js";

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
  const configuration = readStripePaymentLinksIngressConfiguration();
  const temporalConnection = await connectTemporalClient(
    configuration.temporal,
  );
  const temporal = new StripePaymentLinksTemporalClient(
    temporalConnection.client,
    configuration,
  );
  const application = new StripePaymentLinksApplication(
    configuration,
    temporal,
  );
  const bot = createStripePaymentLinksTelegramBot(
    configuration.telegramBotToken,
    application,
    configuration.modelName,
  );
  registerStripePaymentLinksTelegramErrorBoundary(bot);
  const inboundMcpServer = createStripeInboundMcpHttpServer(
    configuration,
    application,
  );

  let inboundMcpListening = false;
  let shutdownPromise: Promise<void> | undefined;
  const shutdown = (signal?: NodeJS.Signals): Promise<void> => {
    shutdownPromise ??= (async () => {
      if (signal) console.info("stripe_payment_links_agent_stopping", { signal });
      await bot.stop().catch(() => undefined);
      if (inboundMcpListening) {
        await new Promise<void>(resolve =>
          inboundMcpServer.close(() => resolve()),
        );
      }
      await temporalConnection.close();
    })();
    return shutdownPromise;
  };
  process.once("SIGINT", signal => void shutdown(signal));
  process.once("SIGTERM", signal => void shutdown(signal));

  try {
    await listen(
      inboundMcpServer,
      configuration.mcp.host,
      configuration.mcp.port,
    );
    inboundMcpListening = true;
    console.info("stripe_agent_mcp_started", {
      host: configuration.mcp.host,
      port: configuration.mcp.port,
      path: "/mcp",
    });
    await bot.start({
      allowed_updates: ["message"],
      onStart: () =>
        console.info("stripe_payment_links_agent_started", {
          taskQueue: configuration.temporal.taskQueue,
        }),
    });
  } finally {
    await shutdown();
  }
}

try {
  await run();
} catch (error) {
  console.error(
    error instanceof StripePaymentLinksConfigurationError
      ? error.message
      : "Stripe Payment Links Agent stopped unexpectedly.",
    error instanceof StripePaymentLinksConfigurationError
      ? undefined
      : { errorName: error instanceof Error ? error.name : "UnknownError" },
  );
  process.exitCode = 1;
}
