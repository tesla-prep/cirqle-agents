export type DependencyName = "gbrain" | "gmail" | "invoice_agent" | "telegram" | "temporal";

export class ReadinessState {
  private readonly dependencies = new Map<DependencyName, boolean>();

  constructor(names: readonly DependencyName[]) {
    for (const name of names) this.dependencies.set(name, false);
  }

  set(name: DependencyName, ready: boolean): void {
    if (this.dependencies.has(name)) this.dependencies.set(name, ready);
  }

  snapshot(): { ready: boolean; dependencies: Record<string, "ready" | "unavailable"> } {
    const dependencies: Record<string, "ready" | "unavailable"> = {};
    for (const [name, ready] of this.dependencies) {
      dependencies[name] = ready ? "ready" : "unavailable";
    }
    return {
      ready: [...this.dependencies.values()].every(Boolean),
      dependencies,
    };
  }
}
