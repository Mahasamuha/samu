import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { HttpError } from "./errors.js";
import { log } from "./log.js";

/**
 * Writes a JSON body with `cache-control: no-store`. `headers` are added last, so they can override the defaults.
 */
export function sendJson(
  res: ServerResponse,
  status: number,
  value: unknown,
  headers: Record<string, string> = {},
): void {
  res.writeHead(status, {
    "content-type": "application/json",
    "cache-control": "no-store",
    ...headers,
  });
  res.end(JSON.stringify(value));
}

/** Writes the error envelope `{ error: { message, code, reason } }` (docs/phase4-api.md §1) with the error's headers. */
export function sendError(res: ServerResponse, error: HttpError): void {
  sendJson(
    res,
    error.status,
    {
      error: {
        message: error.message,
        code: error.status,
        reason: error.reason,
      },
    },
    error.headers,
  );
}

/**
 * The last stop for anything a request handler throws. An HttpError is rendered as is; anything else is logged
 * as `unhandled_error` (with `context` merged into the log line) and answered as a 500 that reveals nothing.
 * If the response has already started it can't be changed, so the connection is destroyed instead.
 * @returns The status the request ended with.
 */
export function respondWithError(
  res: ServerResponse,
  e: unknown,
  context: Record<string, unknown> = {},
): number {
  let error: HttpError;
  if (e instanceof HttpError) error = e;
  else {
    log("unhandled_error", {
      ...context,
      error: e instanceof Error ? e.stack : String(e),
    });
    error = new HttpError(500, "Internal error");
  }
  if (res.headersSent) res.destroy();
  else sendError(res, error);
  return error.status;
}

/**
 * Reads the request body into one buffer.
 * @throws HttpError 413 `payload_too_large` (with `connection: close`) when the declared length or the bytes
 *   actually received exceed `maxBytes`; the declared length is checked first so an oversized body is never read.
 */
export async function readBody(
  req: IncomingMessage,
  maxBytes: number,
): Promise<Buffer<ArrayBuffer>> {
  if (Number(req.headers["content-length"]) > maxBytes)
    throw new HttpError(413, "Request body too large", { connection: "close" });
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > maxBytes)
      throw new HttpError(413, "Request body too large", {
        connection: "close",
      });
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/**
 * Parses a request body that must be a JSON object.
 * @throws HttpError 400 `invalid_body` when it isn't JSON, or is JSON but not an object (an array counts as not).
 */
export function parseJsonObject(body: Buffer): unknown {
  let value: unknown;
  try {
    value = JSON.parse(body.toString("utf8"));
  } catch {
    throw new HttpError(400, "Request body must be JSON");
  }
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new HttpError(400, "Request body must be a JSON object");
  return value;
}

/**
 * The request's path, taken from the raw request target rather than a parsed URL: `new URL` reads `//x/healthz`
 * as `/healthz`, which would let a doubled slash reach a route it shouldn't.
 */
export function pathname(req: IncomingMessage): string {
  return (req.url ?? "/").split("?", 1)[0] ?? "/";
}

/** A request header as a single string; undefined when absent or sent more than once. */
export function header(req: IncomingMessage, name: string): string | undefined {
  const value = req.headers[name];
  return typeof value === "string" ? value : undefined;
}

export interface ShutdownOptions {
  /** Runs after the server has stopped accepting connections and before the process exits, e.g. closing a database pool. */
  onClosed?: () => Promise<void> | void;
  /** How long to wait for open connections before exiting anyway. Defaults to 10 s. */
  graceMs?: number;
}

/** Closes `server` and exits on SIGTERM or SIGINT, logging a `shutdown` event; exits regardless after `graceMs`. */
export function shutdownOnSignal(
  server: Server,
  options: ShutdownOptions = {},
): void {
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    process.on(signal, () => {
      log("shutdown", { signal });
      server.close(() => {
        void Promise.resolve(options.onClosed?.()).finally(() =>
          process.exit(0),
        );
      });
      setTimeout(() => process.exit(0), options.graceMs ?? 10_000).unref();
    });
  }
}
