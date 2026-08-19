import type { Server } from "node:http";

import {
  assertTemporalConnectionConfiguration,
  connectTemporalClient,
  type TemporalClientConnection,
} from "@cirqle/orchestration";

import {
  readCustomerFacingConfiguration,
  type CustomerFacingConfiguration,
} from "./config.js";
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

async function startIngress(
  configuration: CustomerFacingConfiguration,
  logger: CustomerFacingLogger,
): Promise<{ server: Server; connection: TemporalClientConnection }> {
  const connection = await connectTemporalClient(configuration.temporal);
  try {
    const server = createCustomerFacingHttpServer({
      configuration,
      temporal: new CustomerConversationTemporalClient(
        connection.client,
        configuration.temporal,
      ),
      logger,
    });
    await listenCustomerFacingHttpServer(server, configuration);
    return { server, connection };
  } catch (error) {
    await connection.close();
    throw error;
  }
}

async function main(): Promise<void> {
  const logger = new CustomerFacingLogger();
  const configuration = readCustomerFacingConfiguration();
  assertTemporalConnectionConfiguration(configuration.temporal);
  const worker = await startCustomerFacingWorker(configuration);
  let server: Server;
  let temporalConnection: TemporalClientConnection;
  try {
    ({ server, connection: temporalConnection } = await startIngress(
      configuration,
      logger,
    ));
  } catch (error) {
    await worker.shutdown();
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
