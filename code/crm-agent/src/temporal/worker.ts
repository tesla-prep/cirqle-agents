import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { connectTemporalWorker } from "@cirqle/orchestration";
import { Worker, type NativeConnection } from "@temporalio/worker";

import type { CrmAgentConfiguration } from "../config.js";
import {
  createApprovedOutcomeAgent,
  createMcpConversationAgent,
  createProposalBuilderAgent,
  createReviewInterpreterAgent,
  createTelegramHubSpotAgent,
} from "../crm-agent.js";
import { GBrainMcpConnection } from "../gbrain-mcp.js";
import { HubSpotMcpConnection } from "../hubspot-mcp.js";
import { OfficialHubSpotMcpConnection } from "../official-hubspot-mcp.js";
import { CrmAgentRuntime } from "../runtime.js";
import { TelegramReviewPublisher } from "../telegram-review.js";
import { createCrmActivities } from "./activities.js";

export interface CrmWorkerHandle {
  completion: Promise<void>;
  officialToolCount: number;
  shutdown(): Promise<void>;
}

interface WorkerResources {
  connection?: NativeConnection;
  gbrain: GBrainMcpConnection;
  hubSpot: HubSpotMcpConnection;
  officialHubSpot: OfficialHubSpotMcpConnection;
  runtime: CrmAgentRuntime;
}

export async function startCrmWorker(
  configuration: CrmAgentConfiguration,
): Promise<CrmWorkerHandle> {
  const gbrain = new GBrainMcpConnection(configuration);
  const hubSpot = new HubSpotMcpConnection(configuration);
  const officialHubSpot = new OfficialHubSpotMcpConnection(configuration);
  const runtime = new CrmAgentRuntime(configuration);
  const telegramReviewPublisher = new TelegramReviewPublisher(
    configuration.telegramBotToken,
    configuration.telegramChatId,
  );
  let connection: NativeConnection | undefined;

  try {
    await gbrain.connectAndPreflight();
    await hubSpot.connectAndPreflight();
    const officialToolCount = await officialHubSpot.connectAndPreflight();
    connection = await connectTemporalWorker(configuration.temporal);
    const activities = createCrmActivities({
      approvedOutcomeAgent: createApprovedOutcomeAgent(
        hubSpot.servers,
        configuration.modelName,
      ),
      telegramAgent: createTelegramHubSpotAgent(
        officialHubSpot.servers,
        configuration.modelName,
      ),
      mcpConversationAgent: createMcpConversationAgent(
        officialHubSpot.servers,
        configuration.modelName,
      ),
      proposalBuilderAgent: createProposalBuilderAgent(
        officialHubSpot.servers,
        configuration.modelName,
      ),
      reviewInterpreterAgent: createReviewInterpreterAgent(
        configuration.modelName,
      ),
      telegramReviewPublisher,
      gbrain,
      runtime,
    });
    const worker = await Worker.create({
      connection,
      namespace: configuration.temporal.namespace,
      taskQueue: configuration.temporal.crmTaskQueue,
      workflowsPath: resolveWorkflowsPath(),
      activities,
      maxConcurrentActivityTaskExecutions:
        configuration.limits.maxConcurrentRuns,
      defaultHeartbeatThrottleInterval: "250ms",
    });
    const healthHeartbeat = startHealthHeartbeat(configuration.healthFilePath);
    const resources: WorkerResources = {
      connection,
      gbrain,
      hubSpot,
      officialHubSpot,
      runtime,
    };
    let stopping = false;
    const completion = worker.run().finally(async () => {
      if (healthHeartbeat) clearInterval(healthHeartbeat);
      await closeWorkerResources(resources);
    });

    return {
      completion,
      officialToolCount,
      shutdown: async () => {
        if (!stopping) {
          stopping = true;
          if (worker.getState() === "RUNNING") worker.shutdown();
        }
        await completion;
      },
    };
  } catch (error) {
    await closeWorkerResources({
      ...(connection ? { connection } : {}),
      gbrain,
      hubSpot,
      officialHubSpot,
      runtime,
    });
    throw error;
  }
}

async function closeWorkerResources(
  resources: WorkerResources,
): Promise<void> {
  await resources.gbrain.close();
  await resources.hubSpot.close();
  await resources.officialHubSpot.close();
  await resources.runtime.close();
  await resources.connection?.close();
}

function resolveWorkflowsPath(): string {
  const extension = import.meta.url.endsWith(".ts") ? "ts" : "js";
  return fileURLToPath(new URL(`./workflows.${extension}`, import.meta.url));
}

function startHealthHeartbeat(
  healthFilePath: string | undefined,
): NodeJS.Timeout | undefined {
  if (!healthFilePath) return undefined;
  const touch = (): void => {
    writeFileSync(healthFilePath, `${Date.now()}\n`, { mode: 0o600 });
  };
  touch();
  const heartbeat = setInterval(touch, 30_000);
  heartbeat.unref();
  return heartbeat;
}
