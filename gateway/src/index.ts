import { randomUUID } from "node:crypto";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import {
  HttpError,
  log,
  parseJsonObject,
  pathname as requestPath,
  readBody,
  respondWithError,
  sendJson,
  shutdownOnSignal,
  TokenVerifier,
} from "@samu/server-kit";
import { AccountsClient } from "./accountsClient.js";
import { ResponseCapture } from "./capture.js";
import { loadConfig } from "./config.js";
import { BodyLog, DebugSwitch } from "./logging.js";
import { forward, type Upstream } from "./proxy.js";
import { RateLimiter } from "./rateLimit.js";
import { VirtualKeyResolver } from "./virtualKey.js";

const config = loadConfig();
const verifier = new TokenVerifier(config);
const limiter = new RateLimiter(
  config.rateLimit.perMinute,
  config.rateLimit.burst,
);
const accounts = new AccountsClient({
  baseUrl: config.accountsUrl,
  serviceToken: config.accountsGatewayToken,
});
const virtualKeys = new VirtualKeyResolver({ accounts });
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
  const pathname = requestPath(req);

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
    status = respondWithError(res, e, { requestId });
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

const server = createServer((req, res) => void handle(req, res));
server.listen(config.port, () =>
  log("listening", {
    version: config.version,
    port: config.port,
    bodyLogRetentionMs: config.logBodyRetentionMs,
  }),
);

process.on("SIGUSR2", () => debug.toggle());
shutdownOnSignal(server);
