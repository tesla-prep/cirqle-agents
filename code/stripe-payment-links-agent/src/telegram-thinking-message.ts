import type { InputRichMessageWithoutUpload } from "grammy/types";

const REFRESH_INTERVAL_MS = 1_000;

export interface TelegramThinkingMessagePort {
  send(message: InputRichMessageWithoutUpload): Promise<number>;
  edit(
    messageId: number,
    message: InputRichMessageWithoutUpload,
  ): Promise<void>;
  delete(messageId: number): Promise<void>;
}

function formatElapsedTime(startedAt: number): string {
  const totalSeconds = Math.max(
    0,
    Math.floor((Date.now() - startedAt) / 1_000),
  );
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return minutes === 0 ? `${seconds}s` : `${minutes}m ${seconds}s`;
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function displayModelName(modelName: string): string {
  return modelName.charAt(0).toUpperCase() + modelName.slice(1);
}

export class TelegramThinkingMessage {
  private readonly startedAt = Date.now();
  private activeRefresh: Promise<void> | undefined;
  private refreshTimer: NodeJS.Timeout | undefined;
  private messageId: number | undefined;
  private enabled = true;
  private stopped = false;

  constructor(
    private readonly modelName: string,
    private readonly port: TelegramThinkingMessagePort,
  ) {}

  async start(): Promise<void> {
    await this.refresh();
    if (!this.enabled || this.stopped) return;
    this.refreshTimer = setInterval(
      () => void this.refresh(),
      REFRESH_INTERVAL_MS,
    );
    this.refreshTimer.unref();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.stopRefreshTimer();
    await this.activeRefresh;
    const messageId = this.messageId;
    this.messageId = undefined;
    if (messageId === undefined) return;
    try {
      await this.port.delete(messageId);
    } catch (error) {
      console.warn("stripe_telegram_thinking_message_delete_failed", {
        errorName: error instanceof Error ? error.name : "UnknownError",
      });
    }
  }

  private refresh(): Promise<void> {
    if (this.activeRefresh) return this.activeRefresh;
    if (!this.enabled || this.stopped) return Promise.resolve();
    this.activeRefresh = this.sendCurrentMessage()
      .catch(error => {
        this.enabled = false;
        this.stopRefreshTimer();
        console.warn("stripe_telegram_thinking_message_failed", {
          errorName: error instanceof Error ? error.name : "UnknownError",
        });
      })
      .finally(() => {
        this.activeRefresh = undefined;
      });
    return this.activeRefresh;
  }

  private async sendCurrentMessage(): Promise<void> {
    const modelName = escapeHtml(displayModelName(this.modelName));
    const message = {
      html: `<footer>Thinking · <code>${modelName}</code> · ${formatElapsedTime(this.startedAt)}</footer>`,
      skip_entity_detection: true,
    } satisfies InputRichMessageWithoutUpload;
    if (this.messageId === undefined) {
      this.messageId = await this.port.send(message);
      return;
    }
    await this.port.edit(this.messageId, message);
  }

  private stopRefreshTimer(): void {
    if (!this.refreshTimer) return;
    clearInterval(this.refreshTimer);
    this.refreshTimer = undefined;
  }
}
