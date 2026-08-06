import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { Bot } from "grammy";
import { Worker, type NativeConnection } from "@temporalio/worker";

import type { InvoiceWorkerConfiguration } from "../config.js";
import { InvoiceWorkerSnapshotClient } from "../invoice-snapshots/invoice-worker-snapshot-client.js";
import { createInvoiceRecognitionAgent } from "../invoice-recognition-agent.js";
import { InvoiceAgentRuntime } from "../invoice-runtime.js";
import { InvoiceMcpConnections } from "../mcp-clients.js";
import { createInvoiceActivities } from "./invoice-activities.js";
import { connectInvoiceTemporalWorker } from "./connection.js";

export interface InvoiceWorkerHandle {
  completion: Promise<void>;
  shutdown(): Promise<void>;
}

interface WorkerResources {
  connection: NativeConnection;
  mcp: InvoiceMcpConnections;
  runtime: InvoiceAgentRuntime;
}

export async function startInvoiceWorker(
  configuration: InvoiceWorkerConfiguration,
): Promise<InvoiceWorkerHandle> {
  const snapshot = new InvoiceWorkerSnapshotClient(configuration.snapshot);
  const mcp = new InvoiceMcpConnections(configuration);
  const runtime = new InvoiceAgentRuntime(configuration);
  let connection: NativeConnection | undefined;

  try {
    await snapshot.preflight();
    await mcp.connectAndPreflight();
    connection = await connectInvoiceTemporalWorker(configuration.temporal);
    const agent = createInvoiceRecognitionAgent(
      mcp.servers,
      configuration.gbrainModelName,
    );
    const activities = createInvoiceActivities({
      snapshot,
      runtime,
      agent,
      mcp,
      telegramBot: new Bot(configuration.telegramBotToken),
    });
    const worker = await Worker.create({
      connection,
      namespace: configuration.temporal.namespace,
      taskQueue: configuration.temporal.invoiceTaskQueue,
      workflowsPath: resolveWorkflowsPath(),
      activities,
      maxConcurrentActivityTaskExecutions:
        configuration.limits.maxConcurrentActivities,
    });
    const healthHeartbeat = startHealthHeartbeat(configuration.healthFilePath);
    let stopping = false;
    const resources: WorkerResources = { connection, mcp, runtime };
    const completion = worker.run().finally(async () => {
      if (healthHeartbeat) {
        clearInterval(healthHeartbeat);
      }
      await closeWorkerResources(resources);
    });

    return {
      completion,
      shutdown: async () => {
        if (!stopping) {
          stopping = true;
          if (worker.getState() === "RUNNING") {
            worker.shutdown();
          }
        }
        await completion;
      },
    };
  } catch (error) {
    await closeWorkerResources({
      ...(connection ? { connection } : {}),
      mcp,
      runtime,
    });
    throw error;
  }
}

async function closeWorkerResources(resources: {
  connection?: NativeConnection;
  mcp: InvoiceMcpConnections;
  runtime: InvoiceAgentRuntime;
}): Promise<void> {
  await resources.mcp.close();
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
  if (!healthFilePath) {
    return undefined;
  }
  const touch = (): void => {
    writeFileSync(healthFilePath, `${Date.now()}\n`, { mode: 0o600 });
  };
  touch();
  const heartbeat = setInterval(touch, 30_000);
  heartbeat.unref();
  return heartbeat;
}
