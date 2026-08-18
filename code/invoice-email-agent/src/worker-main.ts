import {
  setSensitiveDataLoggingEnabled,
  setTracingDisabled,
} from "@openai/agents";

import {
  InvoiceEmailConfigurationError,
  readInvoiceEmailConfiguration,
} from "./config.js";
import { getSafeErrorName } from "./safe-error-name.js";
import { startInvoiceEmailWorker } from "./temporal/worker.js";

async function run(): Promise<void> {
  setTracingDisabled(true);
  setSensitiveDataLoggingEnabled(false);
  const configuration = readInvoiceEmailConfiguration();
  const worker = await startInvoiceEmailWorker(configuration);
  console.info("invoice_email_worker_started", {
    taskQueue: configuration.temporal.taskQueue,
  });
  let shutdownPromise: Promise<void> | undefined;
  const shutdown = (signal?: NodeJS.Signals): Promise<void> => {
    shutdownPromise ??= (async () => {
      if (signal) console.info("invoice_email_worker_stopping", { signal });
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
    error instanceof InvoiceEmailConfigurationError
      ? error.message
      : "Invoice Email Worker stopped unexpectedly.",
    error instanceof InvoiceEmailConfigurationError
      ? undefined
      : { errorName: getSafeErrorName(error) },
  );
  process.exitCode = 1;
}
