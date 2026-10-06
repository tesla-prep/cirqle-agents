import type { Server } from "node:http";

import { connectTemporalClient } from "@cirqle/orchestration";
import { Client } from "@temporalio/client";

import { CrmApplication } from "./application.js";
import {
  CrmAgentConfigurationError,
  readCrmAgentConfiguration,
} from "./config.js";
import { createCrmInboundMcpApp } from "./inbound-mcp-server.js";
import { CrmTemporalClient } from "./temporal/workflow-client.js";
import { createCrmTemporalDataConverter } from "./temporal/payload-storage.js";
import {
  createCrmTelegramBot,
  registerTelegramErrorBoundary,
} from "./telegram-bot.js";

async function listen(
  app: ReturnType<typeof createCrmInboundMcpApp>,
  host: string,
  port: number,
): Promise<Server> {
  return await new Promise((resolve, reject) => {
    const server = app.listen(port, host);
    server.once("listening", () => resolve(server));
    server.once("error", reject);
  });
}

async function run(): Promise<void> {
  const configuration = readCrmAgentConfiguration();
  const temporalConnection = await connectTemporalClient(
    configuration.temporal,
  );
  const temporal = new CrmTemporalClient(
    new Client({
      connection: temporalConnection.client.connection,
      namespace: configuration.temporal.namespace,
      dataConverter: createCrmTemporalDataConverter(
        configuration.officialHubSpot.tokenFile,
        false,
      ),
    }),
    configuration.temporal,
    configuration.limits.runTimeoutMs,
  );
  await temporal.ensureReconciliationStarted(
    configuration.limits.reconciliationIntervalMs,
    configuration.telegramChatId,
  );
  const application = new CrmApplication(
    configuration,
    temporal,
  );
  const inboundServer = await listen(
    createCrmInboundMcpApp(configuration, application),
    configuration.host,
    configuration.port,
  );
  const bot = createCrmTelegramBot(
    configuration.telegramBotToken,
    application,
    configuration.modelName,
  );
  registerTelegramErrorBoundary(bot);

  let shutdownPromise: Promise<void> | undefined;
  const shutdown = (signal?: NodeJS.Signals): Promise<void> => {
    shutdownPromise ??= (async () => {
      if (signal) console.info("crm_agent_stopping", { signal });
      await bot.stop().catch(() => undefined);
      await new Promise<void>(resolve => inboundServer.close(() => resolve()));
      await temporalConnection.close();
    })();
    return shutdownPromise;
  };
  process.once("SIGINT", signal => void shutdown(signal));
  process.once("SIGTERM", signal => void shutdown(signal));

  try {
    await bot.start({
      allowed_updates: ["message", "guest_message", "callback_query"],
      onStart: () =>
        console.info("crm_agent_started", {
          taskQueue: configuration.temporal.crmTaskQueue,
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
    error instanceof CrmAgentConfigurationError
      ? error.message
      : "CRM Agent stopped unexpectedly.",
    error instanceof CrmAgentConfigurationError
      ? undefined
      : { errorName: error instanceof Error ? error.name : "UnknownError" },
  );
  process.exitCode = 1;
}
