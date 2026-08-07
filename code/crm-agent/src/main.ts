import type { Server } from "node:http";

import {
  setSensitiveDataLoggingEnabled,
  setTracingDisabled,
} from "@openai/agents";

import { CrmApplication } from "./application.js";
import {
  CrmAgentConfigurationError,
  readCrmAgentConfiguration,
} from "./config.js";
import {
  createApprovedOutcomeAgent,
  createTelegramHubSpotAgent,
} from "./crm-agent.js";
import { HubSpotMcpConnection } from "./hubspot-mcp.js";
import { createCrmInboundMcpApp } from "./inbound-mcp-server.js";
import { OfficialHubSpotMcpConnection } from "./official-hubspot-mcp.js";
import { CrmAgentRuntime } from "./runtime.js";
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
  setTracingDisabled(true);
  setSensitiveDataLoggingEnabled(false);
  const configuration = readCrmAgentConfiguration();
  const hubSpot = new HubSpotMcpConnection(configuration);
  const officialHubSpot = new OfficialHubSpotMcpConnection(configuration);
  await hubSpot.connectAndPreflight();
  let officialToolCount: number;
  try {
    officialToolCount = await officialHubSpot.connectAndPreflight();
  } catch (error) {
    await hubSpot.close();
    throw error;
  }
  const runtime = new CrmAgentRuntime(configuration);
  const approvedOutcomeAgent = createApprovedOutcomeAgent(
    hubSpot.servers,
    configuration.modelName,
  );
  const telegramAgent = createTelegramHubSpotAgent(
    officialHubSpot.servers,
    configuration.modelName,
  );
  const application = new CrmApplication(
    configuration,
    approvedOutcomeAgent,
    telegramAgent,
    runtime,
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
      await hubSpot.close();
      await officialHubSpot.close();
      await runtime.close();
    })();
    return shutdownPromise;
  };
  process.once("SIGINT", signal => void shutdown(signal));
  process.once("SIGTERM", signal => void shutdown(signal));

  try {
    await bot.start({
      allowed_updates: ["message"],
      onStart: () =>
        console.info("crm_agent_started", { officialToolCount }),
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
