export type AdmissionResult<T> =
  | { accepted: true; value: T }
  | { accepted: false };

/**
 * One run at a time per key, so a chat or a replayed request never races
 * itself. Different keys are admitted freely: Temporal owns how much work
 * actually executes at once.
 */
export class SingleRunPerKeyAdmission {
  private readonly activeKeys = new Set<string>();

  async run<T>(key: string, operation: () => Promise<T>): Promise<AdmissionResult<T>> {
    if (this.activeKeys.has(key)) return { accepted: false };
    this.activeKeys.add(key);
    try {
      return { accepted: true, value: await operation() };
    } finally {
      this.activeKeys.delete(key);
    }
  }
}
