import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Config } from "./config.js";
import { HttpError } from "./errors.js";
import { log } from "./logging.js";

export interface Deps {
  config: Pick<Config, "version">;
  /** Database status for /healthz. Must not throw; false means unavailable. */
  dbHealthy: () => Promise<boolean>;
}

/**
 * Builds the request handler. Only GET /healthz exists so far; every other route is a 404 in the JSON envelope
 * (docs/phase4-api.md §1). Routes are added with the work packages that implement them.
 */
export function createHandler(
  deps: Deps,
): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  return async (req, res) => {
    const requestId = randomUUID();
    const startedAt = performance.now();
    // Matched on the raw request target, not a parsed URL: `new URL` reads `//x/healthz` as `/healthz`.
    const pathname = (req.url ?? "/").split("?", 1)[0] ?? "/";
    let status = 500;
    try {
      if (req.method === "GET" && pathname === "/healthz") {
        const dbOk = await deps.dbHealthy();
        status = 200;
        sendJson(res, status, {
          status: "ok",
          version: deps.config.version,
          db: dbOk ? "ok" : "unavailable",
        });
        return;
      }
      throw new HttpError(404, "Not found");
    } catch (e) {
      status = e instanceof HttpError ? e.status : 500;
      if (!(e instanceof HttpError))
        log("unhandled_error", {
          requestId,
          error: e instanceof Error ? e.stack : String(e),
        });
      sendError(res, e);
    } finally {
      log("request", {
        requestId,
        method: req.method,
        path: pathname,
        status,
        latencyMs: Math.round(performance.now() - startedAt),
      });
    }
  };
}

function sendError(res: ServerResponse, e: unknown): void {
  const error =
    e instanceof HttpError ? e : new HttpError(500, "Internal error");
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

function sendJson(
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
