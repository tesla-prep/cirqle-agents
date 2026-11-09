import { fileURLToPath } from "node:url";

import { connectTemporalWorker } from "@cirqle/orchestration";
import { Worker } from "@temporalio/worker";
import { Api } from "grammy";

import type { TaskSecretaryWorkerConfiguration } from "../config.js";
import { GBrainClientCredentials } from "../gbrain-client-credentials.js";
import { PlanBoard } from "../plan-board.js";
import { QBrainChats } from "../qbrain-chats.js";
import { TaskExtractor } from "../task-extraction.js";
import { TaskRouter } from "../task-routing.js";
import { createTaskSecretaryActivities } from "./activities.js";

export async function runTaskSecretaryWorker(
  configuration: TaskSecretaryWorkerConfiguration,
  stopSignal: AbortSignal,
): Promise<void> {
  const credentials = new GBrainClientCredentials(configuration.gbrain);
  const qbrain = new QBrainChats(configuration.gbrain.url, credentials);
  const telegram = new Api(configuration.telegramBotToken);
  await telegram.getMe();
  const plan = await PlanBoard.open(configuration.plan);
  await qbrain.connect();
  try {
    const connection = await connectTemporalWorker(configuration.temporal);
    try {
      const worker = await Worker.create({
        connection,
        namespace: configuration.temporal.namespace,
        taskQueue: configuration.taskQueue,
        workflowsPath: fileURLToPath(new URL("./workflows.js", import.meta.url)),
        activities: createTaskSecretaryActivities({
          qbrain,
          extractor: new TaskExtractor(
            configuration.gbrain.url,
            credentials,
            configuration.timeZone,
          ),
          router: new TaskRouter(configuration.gbrain.url, credentials),
          plan,
          telegram,
          reviewerTelegramUserId: configuration.reviewerTelegramUserId,
          timeZone: configuration.timeZone,
        }),
      });
      console.info("task_secretary_worker_started", {
        taskQueue: configuration.taskQueue,
      });
      await worker.runUntil(
        new Promise<void>(resolve =>
          stopSignal.addEventListener("abort", () => resolve(), { once: true }),
        ),
      );
    } finally {
      await connection.close();
    }
  } finally {
    await qbrain.close();
  }
}
