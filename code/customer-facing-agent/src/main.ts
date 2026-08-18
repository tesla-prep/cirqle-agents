import {
  assertTemporalConnectionConfiguration,
  connectTemporalClient,
} from "@cirqle/orchestration";

import { readCustomerFacingConfiguration } from "./config.js";
import {
  closeCustomerFacingHttpServer,
  createCustomerFacingHttpServer,
  listenCustomerFacingHttpServer,
} from "./http-server.js";
import {
  CustomerFacingLogger,
  sanitizedErrorClass,
} from "./logger.js";
import { CustomerConversationTemporalClient } from "./temporal/client.js";
import { startCustomerFacingWorker } from "./temporal/worker.js";

async function main(): Promise<void> {
  const logger = new CustomerFacingLogger();
  const configuration = readCustomerFacingConfiguration();
  assertTemporalConnectionConfiguration(configuration.temporal);
  const worker = await startCustomerFacingWorker(configuration);
  const temporalConnection = await connectTemporalClient(configuration.temporal);
  const temporal = new CustomerConversationTemporalClient(
    temporalConnection.client,
    configuration.temporal,
  );
  const server = createCustomerFacingHttpServer({
    configuration,
    temporal,
    logger,
  });
  try {
    await listenCustomerFacingHttpServer(server, configuration);
  } catch (error) {
    await worker.shutdown();
    await temporalConnection.close();
    throw error;
  }
  logger.write({ event: "service_started" });
  let shutdownStarted = false;
  const shutdown = (): void => {
    if (shutdownStarted) return;
    shutdownStarted = true;
    void closeCustomerFacingHttpServer(server)
      .then(async () => await worker.shutdown())
      .catch(() => undefined);
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
  try {
    await worker.completion;
    if (!shutdownStarted) throw new Error("Customer-facing worker stopped.");
  } finally {
    await closeCustomerFacingHttpServer(server).catch(() => undefined);
    await temporalConnection.close();
  }
  logger.write({ event: "service_stopped" });
}

try {
  await main();
} catch (error) {
  const logger = new CustomerFacingLogger();
  logger.write({
    event: "service_failed",
    errorClass: sanitizedErrorClass(
      error instanceof Error ? error : new Error("Unexpected failure."),
    ),
  });
  process.exitCode = 1;
}
