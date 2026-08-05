import {
  setSensitiveDataLoggingEnabled,
  setTracingDisabled,
} from "@openai/agents";

import {
  InvoiceAgentConfigurationError,
  readInvoiceWorkerConfiguration,
} from "./config.js";
import { getSafeErrorName } from "./safe-error-name.js";
import { startInvoiceWorker } from "./temporal/invoice-worker.js";

async function run(): Promise<void> {
  setTracingDisabled(true);
  setSensitiveDataLoggingEnabled(false);

  const configuration = readInvoiceWorkerConfiguration();
  const worker = await startInvoiceWorker(configuration);
  console.info("invoice_worker_started", {
    taskQueue: configuration.temporal.invoiceTaskQueue,
  });

  let shutdownPromise: Promise<void> | undefined;
  const shutdown = (signal?: NodeJS.Signals): Promise<void> => {
    shutdownPromise ??= (async () => {
      if (signal) {
        console.info("invoice_worker_stopping", { signal });
      }
      await worker.shutdown();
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
    await worker.completion;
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
    console.error("Invoice Worker stopped unexpectedly.", {
      errorType: "worker_startup_or_polling_error",
      errorName: getSafeErrorName(error),
    });
  }
  process.exitCode = 1;
}
