const CHAT_ACTION_REFRESH_INTERVAL_MS = 4_000;

type GroupRequestReaction = "👀" | "👎";
type SendTyping = () => Promise<true>;
type SetReaction = (reaction?: GroupRequestReaction) => Promise<true>;

export class TelegramGroupRequestActivity {
  private refreshTimer: NodeJS.Timeout | undefined;
  private typingEnabled = true;
  private stopped = false;

  constructor(
    private readonly sendTyping: SendTyping,
    private readonly setReaction: SetReaction,
  ) {}

  async start(): Promise<void> {
    await Promise.all([
      this.changeReaction("👀"),
      this.refreshTyping(),
    ]);
    if (!this.typingEnabled || this.stopped) return;
    this.refreshTimer = setInterval(
      () => void this.refreshTyping(),
      CHAT_ACTION_REFRESH_INTERVAL_MS,
    );
    this.refreshTimer.unref();
  }

  async complete(): Promise<void> {
    this.stopTyping();
    await this.changeReaction();
  }

  async fail(): Promise<void> {
    this.stopTyping();
    await this.changeReaction("👎");
  }

  private async refreshTyping(): Promise<void> {
    if (!this.typingEnabled || this.stopped) return;
    try {
      await this.sendTyping();
    } catch (error) {
      this.typingEnabled = false;
      this.stopRefreshTimer();
      console.warn("crm_telegram_group_typing_failed", {
        errorName: error instanceof Error ? error.name : "UnknownError",
      });
    }
  }

  private async changeReaction(
    reaction?: GroupRequestReaction,
  ): Promise<void> {
    try {
      await this.setReaction(reaction);
    } catch (error) {
      console.warn("crm_telegram_group_reaction_failed", {
        reaction: reaction ?? "removed",
        errorName: error instanceof Error ? error.name : "UnknownError",
      });
    }
  }

  private stopTyping(): void {
    this.stopped = true;
    this.stopRefreshTimer();
  }

  private stopRefreshTimer(): void {
    if (!this.refreshTimer) return;
    clearInterval(this.refreshTimer);
    this.refreshTimer = undefined;
  }
}
