/** One JSON line per event on stdout. Callers must never pass tokens, keys or credential fields. */
export function log(event: string, fields: Record<string, unknown> = {}): void {
  console.log(
    JSON.stringify({ time: new Date().toISOString(), event, ...fields }),
  );
}
