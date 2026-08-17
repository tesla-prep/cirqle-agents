import { fileURLToPath } from "node:url";

import { connectTemporalWorker } from "@cirqle/orchestration";
import { Worker } from "@temporalio/worker";

import type { InvoiceEmailConfiguration } from "../config.js";
import { GmailAdapter } from "../gmail-adapter.js";
import { startHealthFile } from "../health-file.js";
import { GBrainInvoiceClient, InvoiceAgentClient } from "../service-clients.js";
import { TelegramAdapter } from "../telegram-adapter.js";

export interface InvoiceEmailWorkerHandle {
  completion: Promise<void>;
  shutdown(): Promise<void>;
}

export async function startInvoiceEmailWorker(
  configuration: InvoiceEmailConfiguration,
): Promise<InvoiceEmailWorkerHandle> {
  const gmail = new GmailAdapter(configuration.gmail);
  const telegram = new TelegramAdapter(configuration.telegram);
  const gbrain = new GBrainInvoiceClient(configuration.gbrain);
  const invoiceAgent = new InvoiceAgentClient(configuration.invoiceAgent);
  await Promise.all([
    gmail.preflight(),
    telegram.preflight(),
    gbrain.preflight(),
    invoiceAgent.preflight(),
  ]);
  const connection = await connectTemporalWorker(configuration.temporal);
  try {
    const worker = await Worker.create({
      connection,
      namespace: configuration.temporal.namespace,
      taskQueue: configuration.temporal.taskQueue,
      workflowsPath: resolveWorkflowsPath(),
      activities: {},
      maxConcurrentActivityTaskExecutions: configuration.limits.maxConcurrentActivities,
    });
    const healthTimer = startHealthFile(configuration.workerHealthFile);
    let stopping = false;
    const completion = worker.run().finally(async () => {
      if (healthTimer) clearInterval(healthTimer);
      await Promise.allSettled([gmail.close(), telegram.close(), connection.close()]);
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
    await Promise.allSettled([gmail.close(), telegram.close(), connection.close()]);
    throw error;
  }
}

function resolveWorkflowsPath(): string {
  const extension = import.meta.url.endsWith(".ts") ? "ts" : "js";
  return fileURLToPath(new URL(`./workflows.${extension}`, import.meta.url));
}
