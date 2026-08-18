import { writeFileSync } from "node:fs";

export function startHealthFile(path: string | undefined): NodeJS.Timeout | undefined {
  if (!path) return undefined;
  const touch = (): void => writeFileSync(path, `${Date.now()}\n`, { mode: 0o600 });
  touch();
  const timer = setInterval(touch, 30_000);
  timer.unref();
  return timer;
}
