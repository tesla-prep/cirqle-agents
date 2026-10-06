import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { connectTemporalWorker } from "@cirqle/orchestration";
import { Worker, type NativeConnection } from "@temporalio/worker";

import type { CrmAgentConfiguration } from "../config.js";
import {
  createMcpConversationAgent,
  createProposalBuilderAgent,
  createReviewInterpreterAgent,
  createTelegramHubSpotAgent,
} from "../crm-agent.js";
import { GBrainMcpConnection } from "../gbrain-mcp.js";
import { OfficialHubSpotMcpConnection } from "../official-hubspot-mcp.js";
import { CrmAgentRuntime } from "../runtime.js";
import { TelegramReviewPublisher } from "../telegram-review.js";
import { HubSpotRestMutationPort } from "../hubspot-rest.js";
import { CrmMutationGateway } from "../mutation-gateway.js";
import { createCrmActivities } from "./activities.js";
import { createCrmTemporalDataConverter } from "./payload-storage.js";

export interface CrmWorkerHandle {
  completion: Promise<void>;
  officialToolCount: number;
  shutdown(): Promise<void>;
}

interface WorkerResources {
  connection?: NativeConnection;
  gbrain: GBrainMcpConnection;
  officialHubSpot: OfficialHubSpotMcpConnection;
  runtime: CrmAgentRuntime;
}

export async function startCrmWorker(
  configuration: CrmAgentConfiguration,
): Promise<CrmWorkerHandle> {
  const gbrain = new GBrainMcpConnection(configuration);
  const officialHubSpot = new OfficialHubSpotMcpConnection(configuration);
  const runtime = new CrmAgentRuntime(configuration);
  const telegramReviewPublisher = new TelegramReviewPublisher(
    configuration.telegramBotToken,
    configuration.telegramChatId,
  );
  const mutationGateway = new CrmMutationGateway(
    new HubSpotRestMutationPort(configuration.officialHubSpot),
  );
  let connection: NativeConnection | undefined;
  const dataConverter = createCrmTemporalDataConverter(
    configuration.officialHubSpot.tokenFile,
    true,
  );

  try {
    await gbrain.connectAndPreflight();
    const officialToolCount = await officialHubSpot.connectAndPreflight();
    connection = await connectTemporalWorker(configuration.temporal);
    const activities = createCrmActivities({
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
      mutationGateway,
      gbrain,
      runtime,
    });
    const interactiveWorker = await Worker.create({
      connection,
      dataConverter,
      namespace: configuration.temporal.namespace,
      taskQueue: configuration.temporal.crmTaskQueue,
      workflowsPath: resolveWorkflowsPath(),
      activities,
      defaultHeartbeatThrottleInterval: "250ms",
    });
    const reconciliationWorker = await Worker.create({
      connection,
      dataConverter,
      namespace: configuration.temporal.namespace,
      taskQueue: configuration.temporal.crmReconciliationTaskQueue,
      activities: {
        reconcileGBrain: activities.reconcileGBrain,
        buildProposalBatch: activities.buildProposalBatch,
        publishProposalBatch: activities.publishProposalBatch,
      },
      maxConcurrentActivityTaskExecutions: 2,
      defaultHeartbeatThrottleInterval: "250ms",
    });
    const healthHeartbeat = startHealthHeartbeat(configuration.healthFilePath);
    const resources: WorkerResources = {
      connection,
      gbrain,
      officialHubSpot,
      runtime,
    };
    const workers = [interactiveWorker, reconciliationWorker];
    const workerRuns = workers.map(async worker => await worker.run());
    let stopping = false;
    const completion = (async () => {
      try {
        await Promise.race(workerRuns);
      } finally {
        for (const worker of workers) {
          if (worker.getState() === "RUNNING") worker.shutdown();
        }
        await Promise.allSettled(workerRuns);
        if (healthHeartbeat) clearInterval(healthHeartbeat);
        await closeWorkerResources(resources);
      }
    })();

    return {
      completion,
      officialToolCount,
      shutdown: async () => {
        if (!stopping) {
          stopping = true;
          for (const worker of workers) {
            if (worker.getState() === "RUNNING") worker.shutdown();
          }
        }
        await completion;
      },
    };
  } catch (error) {
    await closeWorkerResources({
      ...(connection ? { connection } : {}),
      gbrain,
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
