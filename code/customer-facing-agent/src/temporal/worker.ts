import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { connectTemporalWorker } from "@cirqle/orchestration";
import { Worker, type NativeConnection } from "@temporalio/worker";

import { CustomerCapabilities } from "../capabilities.js";
import type { CustomerFacingConfiguration } from "../config.js";
import { DestinationAgent } from "../destination-agent.js";
import { DestinationResponder } from "../destination-responder.js";
import { ModelRuntime } from "../model-runtime.js";
import { ReceptionClassifier } from "../reception-classifier.js";
import { RespondIoGateway } from "../respond-io-gateway.js";
import { createCustomerFacingActivities } from "./activities.js";

export type CustomerFacingWorkerHandle = {
  completion: Promise<void>;
  shutdown(): Promise<void>;
};

type WorkerResources = {
  connection?: NativeConnection;
  capabilities: CustomerCapabilities;
  model: ModelRuntime;
};

export async function startCustomerFacingWorker(
  configuration: CustomerFacingConfiguration,
): Promise<CustomerFacingWorkerHandle> {
  const capabilities = new CustomerCapabilities(configuration);
  const model = new ModelRuntime(configuration);
  const classifier = new ReceptionClassifier(model);
  const responder = new DestinationResponder(model);
  const destinationAgent = new DestinationAgent(
    configuration,
    capabilities,
    responder,
  );
  const respondIo = new RespondIoGateway(configuration);
  let connection: NativeConnection | undefined;
  try {
    await Promise.all([
      capabilities.connectAndPreflight(),
      respondIo.preflight(),
    ]);
    const connected = await connectTemporalWorker(configuration.temporal);
    connection = connected;
    const worker = await Worker.create({
      connection: connected,
      namespace: configuration.temporal.namespace,
      taskQueue: configuration.temporal.taskQueue,
      workflowsPath: resolveWorkflowsPath(),
      activities: createCustomerFacingActivities({
        configuration,
        capabilities,
        classifier,
        respondIo,
        destinationAgent,
      }),
      maxConcurrentActivityTaskExecutions:
        configuration.limits.maxConcurrentActivities,
      defaultHeartbeatThrottleInterval: "250ms",
    });
    const heartbeat = startHealthHeartbeat(configuration.workerHealthFile);
    const resources: WorkerResources = {
      connection: connected,
      capabilities,
      model,
    };
    let stopping = false;
    const completion = worker.run().finally(async () => {
      if (heartbeat) clearInterval(heartbeat);
      await closeResources(resources);
    });
    return {
      completion,
      shutdown: async () => {
        if (!stopping) {
          stopping = true;
          if (worker.getState() === "RUNNING") worker.shutdown();
        }
        await completion;
      },
    };
  } catch (error) {
    await closeResources({
      ...(connection ? { connection } : {}),
      capabilities,
      model,
    });
    throw error;
  }
}

function resolveWorkflowsPath(): string {
  const extension = import.meta.url.endsWith(".ts") ? "ts" : "js";
  return fileURLToPath(new URL(`./workflows.${extension}`, import.meta.url));
}

function startHealthHeartbeat(path: string | undefined): NodeJS.Timeout | undefined {
  if (!path) return undefined;
  const touch = (): void => {
    writeFileSync(path, `${Date.now()}\n`, { mode: 0o600 });
  };
  touch();
  const heartbeat = setInterval(touch, 30_000);
  heartbeat.unref();
  return heartbeat;
}

async function closeResources(resources: WorkerResources): Promise<void> {
  // One failing close must not strand the remaining connections.
  await Promise.allSettled([
    resources.capabilities.close(),
    resources.model.close(),
    resources.connection?.close(),
  ]);
}
