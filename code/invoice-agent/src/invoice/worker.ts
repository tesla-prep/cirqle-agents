import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { connectTemporalWorker } from "@cirqle/orchestration";
import { Worker, type NativeConnection } from "@temporalio/worker";
import { Bot } from "grammy";

import type { InvoiceWorkerConfiguration } from "../config.js";
import { InvoiceWorkerClient } from "./worker-client.js";
import { InvoiceAgentRuntime } from "../invoice-agent.js";
import { InvoiceDraftToolService } from "../invoice-draft-tool.js";
import { PostgresPaymentDraftDatabase } from "../payment-providers/database.js";
import { readDraftPaymentStatus } from "../payment-providers/draft-payment-status.js";
import { banksWithDraftReceipts } from "../payment-providers/draft-receipts.js";
import { DirectInvoicePaymentDraftGateway } from "../payment-providers/gateway.js";
import { createInvoiceActivities } from "./activities.js";
import { JeffInvoiceApplication } from "../jeff/application.js";
import { createJeffPaymentWatchActivities } from "../jeff/payment-watch.js";
import { createJeffActivities } from "../jeff/processing.js";
import { JeffGBrainClient } from "../jeff/gbrain-client.js";

export interface InvoiceWorkerHandle {
  completion: Promise<void>;
  shutdown(): Promise<void>;
}

interface WorkerResources {
  connection: NativeConnection;
  paymentDraftDatabase: PostgresPaymentDraftDatabase;
  runtime: InvoiceAgentRuntime;
}

export async function startInvoiceWorker(
  configuration: InvoiceWorkerConfiguration,
): Promise<InvoiceWorkerHandle> {
  const invoiceApi = new InvoiceWorkerClient(configuration.invoiceApi);
  const paymentDraftDatabase = new PostgresPaymentDraftDatabase(
    configuration.paymentDraftDatabaseUrl,
  );
  const paymentDrafts = new DirectInvoicePaymentDraftGateway(
    paymentDraftDatabase,
    { info: (message) => console.info(message) },
  );
  const runtime = new InvoiceAgentRuntime(
    configuration,
    new InvoiceDraftToolService({ invoiceApi, paymentDrafts }),
  );
  let connection: NativeConnection | undefined;

  try {
    await invoiceApi.preflight();
    await paymentDraftDatabase.initialize();
    await paymentDrafts.preflight();
    connection = await connectTemporalWorker(configuration.temporal);
    const activities = createInvoiceActivities({
      invoiceApi,
      runtime,
      telegramBot: new Bot(configuration.telegramBotToken),
      modelName: configuration.gbrainModelName,
    });
    const jeffTarget = configuration.jeff
      ? new JeffGBrainClient(configuration.jeff.processorApi, configuration.jeff.processorApi.clientId)
      : undefined;
    await jeffTarget?.preflight();
    const jeffActivities = jeffTarget ? createJeffActivities({
      target: jeffTarget, invoiceApi, runtime,
      banksWithDraftReceipts: async inputRevisionId =>
        await banksWithDraftReceipts(paymentDraftDatabase, inputRevisionId),
    }) : undefined;
    // The payment watch runs its provider-status command inside this worker
    // rather than through another Temporal workflow.
    const jeffPaymentWatch = jeffTarget && jeffActivities ? createJeffPaymentWatchActivities({
      application: new JeffInvoiceApplication(jeffTarget, async job => {
        await jeffActivities.processJeffCommand(job);
      }),
      readDraftPaymentStatus,
    }) : undefined;
    const worker = await Worker.create({
      connection,
      namespace: configuration.temporal.namespace,
      taskQueue: configuration.temporal.invoiceTaskQueue,
      workflowsPath: resolveWorkflowsPath(),
      activities: {
        ...activities,
        ...jeffActivities,
        ...jeffPaymentWatch,
      },
      maxConcurrentActivityTaskExecutions:
        configuration.limits.maxConcurrentActivities,
    });
    const healthHeartbeat = startHealthHeartbeat(configuration.healthFilePath);
    let stopping = false;
    const resources: WorkerResources = {
      connection,
      paymentDraftDatabase,
      runtime,
    };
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
      paymentDraftDatabase,
      runtime,
    });
    throw error;
  }
}

async function closeWorkerResources(resources: {
  connection?: NativeConnection;
  paymentDraftDatabase: PostgresPaymentDraftDatabase;
  runtime: InvoiceAgentRuntime;
}): Promise<void> {
  await resources.paymentDraftDatabase.close();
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
