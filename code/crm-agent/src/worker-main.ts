import {
  setSensitiveDataLoggingEnabled,
  setTracingDisabled,
} from "@openai/agents";

import {
  CrmAgentConfigurationError,
  readCrmAgentConfiguration,
} from "./config.js";
import { startCrmWorker } from "./temporal/worker.js";

async function run(): Promise<void> {
  setTracingDisabled(true);
  setSensitiveDataLoggingEnabled(false);
  const configuration = readCrmAgentConfiguration();
  const worker = await startCrmWorker(configuration);
  console.info("crm_worker_started", {
    interactiveTaskQueue: configuration.temporal.crmTaskQueue,
    reconciliationTaskQueue:
      configuration.temporal.crmReconciliationTaskQueue,
    officialToolCount: worker.officialToolCount,
  });

  let shutdownPromise: Promise<void> | undefined;
  const shutdown = (signal?: NodeJS.Signals): Promise<void> => {
    shutdownPromise ??= (async () => {
      if (signal) console.info("crm_worker_stopping", { signal });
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
    error instanceof CrmAgentConfigurationError
      ? error.message
      : "CRM Worker stopped unexpectedly.",
    error instanceof CrmAgentConfigurationError
      ? undefined
      : { errorName: error instanceof Error ? error.name : "UnknownError" },
  );
  process.exitCode = 1;
}
