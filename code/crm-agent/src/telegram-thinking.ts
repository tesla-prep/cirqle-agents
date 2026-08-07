import type { InputRichMessageWithoutUpload } from "grammy/types";

import type { CrmRunProgress } from "./runtime.js";

const DRAFT_KEEP_ALIVE_MS = 25_000;

type SendThinkingDraft = (
  richMessage: InputRichMessageWithoutUpload,
) => Promise<true>;

function formatElapsedTime(startedAt: number): string {
  return `${Math.max(0, Math.round((Date.now() - startedAt) / 1_000))}s`;
}

function readableToolName(toolName: string): string {
  const separatorIndex = toolName.lastIndexOf("__");
  const unqualifiedName =
    separatorIndex === -1 ? toolName : toolName.slice(separatorIndex + 2);
  const words = unqualifiedName
    .replace(/^hubspot[_-]?/iu, "")
    .replace(/[_-]+/gu, " ")
    .trim();
  if (!words) return "HubSpot";
  return words.charAt(0).toUpperCase() + words.slice(1);
}

export class TelegramThinkingDraft {
  private readonly startedAt = Date.now();
  private status = "Thinking";
  private pendingUpdate: Promise<void> = Promise.resolve();
  private keepAlive: NodeJS.Timeout | undefined;
  private enabled = true;

  constructor(
    private readonly modelName: string,
    private readonly sendDraft: SendThinkingDraft,
  ) {}

  async start(): Promise<void> {
    this.enqueueUpdate();
    this.keepAlive = setInterval(() => this.enqueueUpdate(), DRAFT_KEEP_ALIVE_MS);
    this.keepAlive.unref();
    await this.pendingUpdate;
  }

  update(progress: CrmRunProgress): void {
    this.status =
      progress.kind === "tool_started"
        ? `Using ${readableToolName(progress.toolName)}`
        : "Reviewing HubSpot result";
    this.enqueueUpdate();
  }

  async stop(): Promise<void> {
    this.stopKeepAlive();
    await this.pendingUpdate;
  }

  private enqueueUpdate(): void {
    const status = this.status;
    this.pendingUpdate = this.pendingUpdate.then(async () => {
      if (!this.enabled) return;
      try {
        await this.sendDraft({
          blocks: [
            {
              type: "thinking",
              text: [
                status,
                " · ",
                { type: "code", text: this.modelName },
                " · ",
                {
                  type: "date_time",
                  text: formatElapsedTime(this.startedAt),
                  unix_time: Math.floor(this.startedAt / 1_000),
                  date_time_format: "r",
                },
              ],
            },
          ],
        });
      } catch (error) {
        this.enabled = false;
        this.stopKeepAlive();
        console.warn("crm_telegram_thinking_draft_failed", {
          errorName: error instanceof Error ? error.name : "UnknownError",
        });
      }
    });
  }

  private stopKeepAlive(): void {
    if (!this.keepAlive) return;
    clearInterval(this.keepAlive);
    this.keepAlive = undefined;
  }
}
