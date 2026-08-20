import {
  setSensitiveDataLoggingEnabled,
  setTracingDisabled,
} from "@openai/agents";

import {
  readStripePaymentLinksWorkerConfiguration,
  StripePaymentLinksConfigurationError,
} from "./config.js";
import { startStripePaymentLinksWorker } from "./temporal/worker.js";

async function run(): Promise<void> {
  setTracingDisabled(true);
  setSensitiveDataLoggingEnabled(false);
  const configuration = readStripePaymentLinksWorkerConfiguration();
  const worker = await startStripePaymentLinksWorker(configuration);
  console.info("stripe_payment_links_worker_started", {
    taskQueue: configuration.temporal.taskQueue,
    stripeMcpToolCount: worker.stripeMcpToolCount,
  });

  let shutdownPromise: Promise<void> | undefined;
  const shutdown = (signal?: NodeJS.Signals): Promise<void> => {
    shutdownPromise ??= (async () => {
      if (signal) console.info("stripe_payment_links_worker_stopping", { signal });
      await worker.shutdown();
    })();
    return shutdownPromise;
  };
  process.once("SIGINT", signal => void shutdown(signal));
  process.once("SIGTERM", signal => void shutdown(signal));

  try {
    await worker.completion;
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
      : "Stripe Payment Links Worker stopped unexpectedly.",
    error instanceof StripePaymentLinksConfigurationError
      ? undefined
      : { errorName: error instanceof Error ? error.name : "UnknownError" },
  );
  process.exitCode = 1;
}
