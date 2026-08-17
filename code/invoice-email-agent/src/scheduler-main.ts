import { connectTemporalClient } from "@cirqle/orchestration";

import {
  InvoiceEmailConfigurationError,
  readInvoiceEmailConfiguration,
} from "./config.js";
import { startHealthFile } from "./health-file.js";
import { getSafeErrorName } from "./safe-error-name.js";
import { GBrainInvoiceClient } from "./service-clients.js";

async function run(): Promise<void> {
  const configuration = readInvoiceEmailConfiguration();
  const temporal = await connectTemporalClient(configuration.temporal);
  const gbrain = new GBrainInvoiceClient(configuration.gbrain);
  await gbrain.preflight();
  const healthTimer = startHealthFile(configuration.schedulerHealthFile);
  console.info("invoice_email_scheduler_started", {
    taskQueue: configuration.temporal.scheduleTaskQueue,
  });
  await new Promise<void>(resolve => {
    const shutdown = (signal: NodeJS.Signals): void => {
      console.info("invoice_email_scheduler_stopping", { signal });
      process.removeListener("SIGINT", shutdown);
      process.removeListener("SIGTERM", shutdown);
      resolve();
    };
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
  });
  if (healthTimer) clearInterval(healthTimer);
  await temporal.close();
}

try {
  await run();
} catch (error) {
  console.error(
    error instanceof InvoiceEmailConfigurationError
      ? error.message
      : "Invoice Email Scheduler stopped unexpectedly.",
    error instanceof InvoiceEmailConfigurationError
      ? undefined
      : { errorName: getSafeErrorName(error) },
  );
  process.exitCode = 1;
}
