import { connectTemporalClient } from "@cirqle/orchestration";

import { StripePaymentLinksApplication } from "./application.js";
import {
  readStripePaymentLinksIngressConfiguration,
  StripePaymentLinksConfigurationError,
} from "./config.js";
import {
  createStripePaymentLinksTelegramBot,
  registerStripePaymentLinksTelegramErrorBoundary,
} from "./telegram-bot.js";
import { StripePaymentLinksTemporalClient } from "./temporal/client.js";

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

  let shutdownPromise: Promise<void> | undefined;
  const shutdown = (signal?: NodeJS.Signals): Promise<void> => {
    shutdownPromise ??= (async () => {
      if (signal) console.info("stripe_payment_links_agent_stopping", { signal });
      await bot.stop().catch(() => undefined);
      await temporalConnection.close();
    })();
    return shutdownPromise;
  };
  process.once("SIGINT", signal => void shutdown(signal));
  process.once("SIGTERM", signal => void shutdown(signal));

  try {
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
