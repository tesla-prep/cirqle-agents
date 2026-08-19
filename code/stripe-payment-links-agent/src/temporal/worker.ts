import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { connectTemporalWorker } from "@cirqle/orchestration";
import { Worker, type NativeConnection } from "@temporalio/worker";

import type { StripePaymentLinksWorkerConfiguration } from "../config.js";
import { resolvePaymentLinkTurn } from "../request-validation.js";
import { PaymentLinkRequestInterpreter } from "../interpreter.js";
import {
  StripePaymentLinkGateway,
  StripeSdkPaymentLinkPort,
} from "../stripe-gateway.js";
import type { StripePaymentLinksActivities } from "./contracts.js";

export interface StripePaymentLinksWorkerHandle {
  completion: Promise<void>;
  shutdown(): Promise<void>;
}

function createActivities(
  configuration: StripePaymentLinksWorkerConfiguration,
  interpreter: PaymentLinkRequestInterpreter,
  gateway: StripePaymentLinkGateway,
): StripePaymentLinksActivities {
  return {
    interpretPaymentLinkRequest: async request => {
      const interpretation = await interpreter.interpret({
        currentMessage: request.currentMessage,
        ...(request.draft ? { draft: request.draft } : {}),
      });
      return resolvePaymentLinkTurn({
        currentMessage: request.currentMessage,
        messageId: request.messageId,
        interpretation,
        currencies: configuration.currencies,
        ...(request.draft ? { draft: request.draft } : {}),
      });
    },
    createStripePaymentLink: async command => await gateway.create(command),
  };
}

export async function startStripePaymentLinksWorker(
  configuration: StripePaymentLinksWorkerConfiguration,
): Promise<StripePaymentLinksWorkerHandle> {
  const interpreter = new PaymentLinkRequestInterpreter(configuration);
  const gateway = new StripePaymentLinkGateway(
    new StripeSdkPaymentLinkPort(configuration),
  );
  let connection: NativeConnection | undefined;
  try {
    await gateway.verifyContract();
    connection = await connectTemporalWorker(configuration.temporal);
    const worker = await Worker.create({
      connection,
      namespace: configuration.temporal.namespace,
      taskQueue: configuration.temporal.taskQueue,
      workflowsPath: resolveWorkflowsPath(),
      activities: createActivities(configuration, interpreter, gateway),
      maxConcurrentActivityTaskExecutions: 2,
    });
    const healthHeartbeat = startHealthHeartbeat(configuration.healthFilePath);
    let stopping = false;
    const completion = worker.run().finally(async () => {
      if (healthHeartbeat) clearInterval(healthHeartbeat);
      await interpreter.close();
      await connection?.close();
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
    await interpreter.close();
    await connection?.close();
    throw error;
  }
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
