import { randomUUID } from "node:crypto";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { TokenVerifier } from "./auth.js";
import { ResponseCapture } from "./capture.js";
import { loadConfig } from "./config.js";
import { HttpError } from "./errors.js";
import { BodyLog, DebugSwitch, log } from "./logging.js";
import { forward, type Upstream } from "./proxy.js";
import { RateLimiter } from "./rateLimit.js";
import { VirtualKeyResolver } from "./virtualKey.js";

const config = loadConfig();
const verifier = new TokenVerifier(config);
const limiter = new RateLimiter(
  config.rateLimit.perMinute,
  config.rateLimit.burst,
);
const virtualKeys = new VirtualKeyResolver({
  accountsUrl: config.accountsUrl,
  serviceToken: config.accountsGatewayToken,
});
const bodySubjects = new Set(config.logBodySubjects);
const debug = new DebugSwitch(config.debugDurationMs);
const bodyLog = new BodyLog(
  config.logDir,
  config.logBodyRetentionMs,
  debug,
  config.debugDurationMs,
);
await bodyLog.init();

// What a route needs to build its upstream request once the caller is authenticated.
interface RouteContext {
  subject: string;
  authorization: string;
}

// The only routes: GET /healthz and the POST routes below, each forwarded to its private upstream.
// Everything else is 404. Routes are added deliberately and recorded in docs/plan.md.
const ROUTES: Record<
  string,
  { enabled: boolean; upstream: (context: RouteContext) => Promise<Upstream> }
> = {
  // The LLM gateway, with the caller's own virtual key (from accounts) attached here.
  "/v1/responses": {
    enabled: true,
    upstream: async (context) => ({
      url: `${config.upstreamUrl}/v1/responses`,
      headers: {
        authorization: `Bearer ${await virtualKeys.get(context.subject, context.authorization)}`,
      },
      onRejected: () => virtualKeys.drop(context.subject),
    }),
  },
  // The MCP server (remote tools). No key: it is reachable only from here.
  "/mcp": {
    enabled: config.mcpUrl !== undefined,
    upstream: () =>
      Promise.resolve({ url: `${config.mcpUrl}/mcp`, headers: {} }),
  },
};

async function handle(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const requestId = randomUUID();
  const startedAt = performance.now();
  // Matched on the raw request target, not a parsed URL: `new URL` reads `//x/v1/responses` as `/v1/responses`.
  const pathname = (req.url ?? "/").split("?", 1)[0] ?? "/";

  if (req.method === "GET" && pathname === "/healthz") {
    sendJson(res, 200, { status: "ok", version: config.version });
    return;
  }

  let status = 500;
  let subject: string | undefined;
  let request: unknown;
  let capture: ResponseCapture | undefined;
  try {
    const route = req.method === "POST" ? ROUTES[pathname] : undefined;
    // A route that is configured off (no MCP_URL) answers like an unknown one, before any token check.
    if (!route?.enabled) throw new HttpError(404, "Not found");

    subject = (await verifier.verify(req.headers.authorization)).subject;

    const retryAfter = limiter.take(subject);
    if (retryAfter > 0)
      throw new HttpError(429, "Rate limit exceeded", {
        "retry-after": String(retryAfter),
      });

    const body = await readBody(req, config.maxBodyBytes);
    request = parseJsonObject(body);

    const upstream = await route.upstream({
      subject,
      authorization: req.headers.authorization as string,
    });

    // Bodies hold prompts and replies: only listed subjects are ever captured, debug mode included.
    if (bodyLog.enabled && bodySubjects.has(subject))
      capture = new ResponseCapture();
    status = await forward(upstream, req, requestId, body, res, capture);
  } catch (e) {
    status = e instanceof HttpError ? e.status : 500;
    if (!(e instanceof HttpError))
      log("unhandled_error", {
        requestId,
        error: e instanceof Error ? e.stack : String(e),
      });
    if (res.headersSent) res.destroy();
    else sendError(res, e);
  } finally {
    const latencyMs = Math.round(performance.now() - startedAt);
    log("request", {
      requestId,
      method: req.method,
      path: pathname,
      status,
      subject,
      latencyMs,
    });
    if (capture) {
      bodyLog
        .write({
          time: new Date().toISOString(),
          requestId,
          subject,
          status,
          latencyMs,
          debug: debug.on,
          request,
          response: capture.summarize(debug.on),
        })
        .catch((e: unknown) =>
          log("body_log_failed", { requestId, error: String(e) }),
        );
    }
  }
}

async function readBody(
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

function parseJsonObject(body: Buffer): unknown {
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

const server = createServer((req, res) => void handle(req, res));
server.listen(config.port, () =>
  log("listening", {
    version: config.version,
    port: config.port,
    bodyLogRetentionMs: config.logBodyRetentionMs,
  }),
);

process.on("SIGUSR2", () => debug.toggle());
for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.on(signal, () => {
    log("shutdown", { signal });
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 10_000).unref();
  });
}
