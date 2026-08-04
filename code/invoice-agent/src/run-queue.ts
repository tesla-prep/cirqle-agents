export class RunQueueError extends Error {
  readonly code: "busy" | "shutdown";

  constructor(code: "busy" | "shutdown") {
    super(`Invoice run queue rejected work: ${code}.`);
    this.name = "RunQueueError";
    this.code = code;
  }
}

interface PendingJob {
  execute(signal: AbortSignal): Promise<void>;
  reject(error: RunQueueError): void;
}

export class BoundedRunQueue {
  private readonly maxConcurrentRuns: number;
  private readonly maxQueueSize: number;
  private readonly pending: PendingJob[] = [];
  private readonly shutdownController = new AbortController();
  private activeRuns = 0;
  private stopped = false;
  private idleResolvers: Array<() => void> = [];

  constructor(maxConcurrentRuns: number, maxQueueSize: number) {
    this.maxConcurrentRuns = maxConcurrentRuns;
    this.maxQueueSize = maxQueueSize;
  }

  async enqueue<T>(
    task: (shutdownSignal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    if (this.stopped) {
      throw new RunQueueError("shutdown");
    }
    if (
      this.activeRuns >= this.maxConcurrentRuns &&
      this.pending.length >= this.maxQueueSize
    ) {
      throw new RunQueueError("busy");
    }

    return await new Promise<T>((resolve, reject) => {
      this.pending.push({
        execute: async (signal) => {
          try {
            resolve(await task(signal));
          } catch (error) {
            reject(error);
          }
        },
        reject,
      });
      this.pump();
    });
  }

  async shutdown(): Promise<void> {
    if (!this.stopped) {
      this.stopped = true;
      this.shutdownController.abort();
      for (const job of this.pending.splice(0)) {
        job.reject(new RunQueueError("shutdown"));
      }
    }

    if (this.activeRuns === 0) {
      return;
    }

    await new Promise<void>((resolve) => {
      this.idleResolvers.push(resolve);
    });
  }

  private pump(): void {
    while (
      !this.stopped &&
      this.activeRuns < this.maxConcurrentRuns &&
      this.pending.length > 0
    ) {
      const job = this.pending.shift();
      if (!job) {
        return;
      }

      this.activeRuns += 1;
      void job
        .execute(this.shutdownController.signal)
        .finally(() => {
          this.activeRuns -= 1;
          if (this.activeRuns === 0 && this.stopped) {
            for (const resolve of this.idleResolvers.splice(0)) {
              resolve();
            }
          }
          this.pump();
        });
    }
  }
}
