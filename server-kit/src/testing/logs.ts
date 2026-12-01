import { mock } from "node:test";

/**
 * Collects what `log` writes to `console.log` for the current test. The returned array fills as lines arrive
 * (each line is JSON). Undo with `mock.restoreAll()`, e.g. in `afterEach`.
 */
export function captureLogs(): string[] {
  const lines: string[] = [];
  mock.method(console, "log", (line: string) => void lines.push(line));
  return lines;
}

/** Drops what `log` writes to `console.log` for the current test. Undo with `mock.restoreAll()`. */
export function silenceLogs(): void {
  mock.method(console, "log", () => undefined);
}
