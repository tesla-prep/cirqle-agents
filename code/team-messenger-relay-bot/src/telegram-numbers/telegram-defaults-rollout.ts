import type { TelegramDefaultsScope, TelegramNumberPool } from "./telegram-number-pool.js";
import type { TelegramNumberAccountName } from "./telegram-number-records.js";
import { TelegramNumberPoolError } from "./telegram-number-settings.js";

/** Numbers the server can't act on now; Apply to all leaves them out, and a later one picks them up. */
const unreachable = new Set(["not-connected", "connecting", "setup-failed", "disconnected", "frozen"]);

/** Where one number is in Apply to all. */
type TelegramRolloutState = "waiting" | "applying" | "applied" | "failed";

/** Apply to all as Directory shows its progress. */
export interface TelegramDefaultsRolloutView {
  startedAt: string;
  startedBy: string;
  scope: TelegramDefaultsScope;
  finishedAt: string | null;
  numbers: {
    accountName: TelegramNumberAccountName;
    phone: string;
    teacher: string | null;
    state: TelegramRolloutState;
    error: string | null;
    /** Telegram asked to wait: the number may be tried again after this. */
    retryAt: string | null;
  }[];
}

/**
 * Apply to all: the defaults go to every number in the background, one number at a time and a few seconds apart, as
 * many profile changes in a row look like spam to Telegram. Progress is kept in memory; a restart ends it, and a new
 * Apply to all only changes what still differs.
 */
export class TelegramDefaultsRollout {
  private current: TelegramDefaultsRolloutView | null = null;

  constructor(
    private readonly pool: Pick<TelegramNumberPool, "list" | "applyDefaults">,
    private readonly pauseMs: () => number = () => 3_000 + Math.random() * 2_000,
  ) {}

  view(): TelegramDefaultsRolloutView | null {
    return this.current;
  }

  async start(scope: TelegramDefaultsScope, actor: string): Promise<TelegramDefaultsRolloutView> {
    if (this.current && !this.current.finishedAt) throw new TelegramNumberPoolError("Apply to all is already running.");
    if (!scope.privacy && !scope.freeProfiles && !scope.teacherProfiles) throw new TelegramNumberPoolError("Choose what to apply.");
    const numbers = (await this.pool.list())
      .filter(number => !unreachable.has(number.status))
      .filter(number => scope.privacy || (number.teacher ? scope.teacherProfiles : scope.freeProfiles));
    const rollout: TelegramDefaultsRolloutView = {
      startedAt: new Date().toISOString(),
      startedBy: actor,
      scope,
      finishedAt: null,
      numbers: numbers.map(number => ({
        accountName: number.accountName,
        phone: number.phone,
        teacher: number.teacher?.name ?? null,
        state: "waiting",
        error: null,
        retryAt: null,
      })),
    };
    this.current = rollout;
    void this.run(rollout, actor);
    return rollout;
  }

  private async run(rollout: TelegramDefaultsRolloutView, actor: string): Promise<void> {
    for (const [index, item] of rollout.numbers.entries()) {
      if (index > 0) await new Promise(resolve => setTimeout(resolve, this.pauseMs()));
      item.state = "applying";
      try {
        await this.pool.applyDefaults(item.accountName, rollout.scope, actor);
        item.state = "applied";
      } catch (error) {
        item.state = "failed";
        item.error = error instanceof Error ? error.message : String(error);
        item.retryAt = error instanceof TelegramNumberPoolError ? (error.retryAt?.toISOString() ?? null) : null;
        console.error(`${item.phone}: applying the defaults failed`, item.error);
      }
    }
    rollout.finishedAt = new Date().toISOString();
  }
}
