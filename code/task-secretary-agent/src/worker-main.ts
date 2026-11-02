import {
  TaskSecretaryConfigurationError,
  readWorkerConfiguration,
} from "./config.js";
import { runTaskSecretaryWorker } from "./temporal/worker.js";

const stop = new AbortController();
process.once("SIGINT", () => stop.abort());
process.once("SIGTERM", () => stop.abort());

try {
  await runTaskSecretaryWorker(readWorkerConfiguration(), stop.signal);
} catch (error) {
  console.error(
    error instanceof TaskSecretaryConfigurationError
      ? error.message
      : "Task Secretary worker stopped unexpectedly.",
    error instanceof Error ? { errorName: error.name } : undefined,
  );
  process.exitCode = 1;
}
