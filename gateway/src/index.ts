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
  VirtualKeyCache,
} from "@samu/server-kit";
import { AccountsClient, relayToAccounts } from "./accountsClient.js";
import { ResponseCapture } from "./capture.js";
import { loadConfig } from "./config.js";
import { sendClientMetadata } from "./connect.js";
import { InternalTokens } from "./internalToken.js";
import { BodyLog, DebugSwitch } from "./logging.js";
import { forward, type Upstream } from "./proxy.js";
import { RateLimiter } from "./rateLimit.js";
import { findRoute } from "./routes.js";

const REQUEST_RECEIVE_TIMEOUT_MS = 30_000;

const config = loadConfig();
const verifier = new TokenVerifier(config);
const limiter = new RateLimiter(
  config.rateLimit.perMinute,
  config.rateLimit.burst,
);
const writeLimiter = new RateLimiter(
  config.rateLimit.writePerMinute,
  config.rateLimit.writeBurst,
);
const accountsOptions = {
  baseUrl: config.accountsUrl,
  serviceToken: config.accountsGatewayToken,
};
const accounts = new AccountsClient(accountsOptions);
const virtualKeys = new VirtualKeyCache({
  accounts: accountsOptions,
  path: "/internal/virtual-key",
});
const internalTokens = new InternalTokens({ accounts });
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

// How each route reaches its private upstream. The routes themselves (the allowlist) are in routes.ts; everything
// else is 404.
const UPSTREAMS: Record<
  "llm" | "mcp",
  { enabled: boolean; upstream: (context: RouteContext) => Promise<Upstream> }
> = {
  // The LLM gateway, with the caller's own virtual key (from accounts) attached here.
  llm: {
    enabled: true,
    upstream: async (context) => ({
      url: `${config.upstreamUrl}/v1/responses`,
      headers: {
        authorization: `Bearer ${await virtualKeys.get(context.subject, context.authorization)}`,
      },
      onRejected: () => virtualKeys.drop(context.subject),
    }),
  },
  // The MCP server (remote tools), with a short-lived internal token from accounts. The phone's own token
  // never goes to it.
  mcp: {
    enabled: config.mcpUrl !== undefined,
    upstream: async (context) => ({
      url: `${config.mcpUrl}/mcp`,
      headers: {
        authorization: `Bearer ${await internalTokens.get(context.subject, context.authorization)}`,
      },
      onRejected: () => internalTokens.drop(context.subject),
    }),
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
    const method = req.method ?? "";
    const route = findRoute(method, pathname);
    if (!route) throw new HttpError(404, "Not found");

    // The one public route needs no token (docs/phase4-api.md §2).
    if (route.target === "client_metadata") {
      sendClientMetadata(res, config.publicBaseUrl);
      status = 200;
      return;
    }

    // A route that is configured off (no MCP_URL) answers like an unknown one, before any token check.
    if (route.target !== "accounts" && !UPSTREAMS[route.target].enabled)
      throw new HttpError(404, "Not found");

    subject = (await verifier.verify(req.headers.authorization)).subject;

    const retryAfter = limiter.take(subject);
    if (retryAfter > 0) throw rateLimited(retryAfter);
    const writeRetryAfter = route.write ? writeLimiter.take(subject) : 0;
    if (writeRetryAfter > 0) throw rateLimited(writeRetryAfter);

    const authorization = req.headers.authorization as string;
    const hasBody = (method === "POST" || method === "PUT") && !route.noBody;
    const body = hasBody ? await readBody(req, config.maxBodyBytes) : undefined;
    const parsed = body && parseJsonObject(body);

    if (route.target === "accounts") {
      // Credential values travel in this body: it is never captured or logged.
      status = await relayToAccounts(
        accounts,
        method,
        pathname,
        authorization,
        parsed,
        res,
      );
    } else {
      request = parsed;
      const upstream = await UPSTREAMS[route.target].upstream({
        subject,
        authorization,
      });

      // Bodies hold prompts and replies: only listed subjects are ever captured, debug mode included.
      if (bodyLog.enabled && bodySubjects.has(subject))
        capture = new ResponseCapture();
      status = await forward(
        upstream,
        req,
        requestId,
        body as Buffer<ArrayBuffer>,
        res,
        capture,
      );
    }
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

function rateLimited(retryAfter: number): HttpError {
  return new HttpError(429, "Rate limit exceeded", {
    "retry-after": String(retryAfter),
  });
}

const server = createServer((req, res) => void handle(req, res));
// Bounds how long a client may take to send its request (a slow-loris guard). Node applies it until the request
// is fully received; it does not touch the response, so long SSE streams are unaffected.
server.requestTimeout = REQUEST_RECEIVE_TIMEOUT_MS;
server.listen(config.port, () =>
  log("listening", {
    version: config.version,
    port: config.port,
    bodyLogRetentionMs: config.logBodyRetentionMs,
  }),
);

process.on("SIGUSR2", () => debug.toggle());
shutdownOnSignal(server);
