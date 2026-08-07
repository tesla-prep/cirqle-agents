export type AdmissionResult<T> =
  | { accepted: true; value: T }
  | { accepted: false };

export class BoundedRunAdmission {
  private readonly activeKeys = new Set<string>();

  constructor(private readonly maximumConcurrentRuns: number) {}

  async run<T>(key: string, operation: () => Promise<T>): Promise<AdmissionResult<T>> {
    if (
      this.activeKeys.has(key) ||
      this.activeKeys.size >= this.maximumConcurrentRuns
    ) {
      return { accepted: false };
    }
    this.activeKeys.add(key);
    try {
      return { accepted: true, value: await operation() };
    } finally {
      this.activeKeys.delete(key);
    }
  }
}
