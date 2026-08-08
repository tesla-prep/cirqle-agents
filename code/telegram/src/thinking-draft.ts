import type { InputRichMessageWithoutUpload } from "grammy/types";

import { displayModelName } from "./rich-html.js";

export type TelegramThinkingProgress =
  | { kind: "tool_started"; toolName: string }
  | { kind: "tool_finished"; toolName: string };

export type TelegramRichMessageDraft = InputRichMessageWithoutUpload;

const DRAFT_REFRESH_INTERVAL_MS = 1_000;

type SendThinkingDraft = (
  richMessage: InputRichMessageWithoutUpload,
) => Promise<true>;

function formatElapsedTime(startedAt: number): string {
  const totalSeconds = Math.max(
    0,
    Math.floor((Date.now() - startedAt) / 1_000),
  );
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return minutes === 0 ? `${seconds}s` : `${minutes}m ${seconds}s`;
}

function escapeRichHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function readableToolName(toolName: string): string {
  const separatorIndex = toolName.lastIndexOf("__");
  const unqualifiedName =
    separatorIndex === -1 ? toolName : toolName.slice(separatorIndex + 2);
  const words = unqualifiedName.replace(/[_-]+/gu, " ").trim();
  if (!words) return "the tool";
  return words.charAt(0).toUpperCase() + words.slice(1);
}

export class TelegramThinkingDraft {
  private readonly startedAt = Date.now();
  private status = "Thinking";
  private activeRefresh: Promise<void> | undefined;
  private refreshTimer: NodeJS.Timeout | undefined;
  private enabled = true;
  private stopped = false;

  constructor(
    private readonly modelName: string,
    private readonly sendDraft: SendThinkingDraft,
  ) {}

  async start(): Promise<void> {
    await this.refresh();
    if (!this.enabled || this.stopped) return;
    this.refreshTimer = setInterval(
      () => void this.refresh(),
      DRAFT_REFRESH_INTERVAL_MS,
    );
    this.refreshTimer.unref();
  }

  update(progress: TelegramThinkingProgress): void {
    this.status =
      progress.kind === "tool_started"
        ? `Using ${readableToolName(progress.toolName)}`
        : "Reviewing the result";
    void this.refresh();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.stopRefreshTimer();
    await this.activeRefresh;
  }

  private refresh(): Promise<void> {
    if (this.activeRefresh) return this.activeRefresh;
    if (!this.enabled || this.stopped) return Promise.resolve();
    this.activeRefresh = this.sendCurrentDraft()
      .catch(error => {
        this.enabled = false;
        this.stopRefreshTimer();
        console.warn("crm_telegram_thinking_draft_failed", {
          errorName: error instanceof Error ? error.name : "UnknownError",
        });
      })
      .finally(() => {
        this.activeRefresh = undefined;
      });
    return this.activeRefresh;
  }

  private async sendCurrentDraft(): Promise<void> {
    const status = escapeRichHtml(this.status);
    const modelName = escapeRichHtml(displayModelName(this.modelName));
    await this.sendDraft({
      markdown: `<tg-thinking>${status} · <code>${modelName}</code> · ${formatElapsedTime(this.startedAt)}</tg-thinking>`,
      skip_entity_detection: true,
    });
  }

  private stopRefreshTimer(): void {
    if (!this.refreshTimer) return;
    clearInterval(this.refreshTimer);
    this.refreshTimer = undefined;
  }
}
