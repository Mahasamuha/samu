import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  callerMayUse,
  identifyCaller,
  type Caller,
  type Identity,
} from "./auth.js";
import { BifrostError } from "./bifrost.js";
import { CONNECTOR_ID_PATTERN } from "./catalog.js";
import type { Config } from "./config.js";
import { HttpError } from "./errors.js";
import { log } from "./logging.js";
import type { Principal, PrincipalStore } from "./principals.js";
import type { ProfileSubject } from "./userinfo.js";

export interface Deps {
  config: Pick<Config, "version" | "serviceTokens">;
  /** Database status for /healthz. Must not throw; false means unavailable. */
  dbHealthy: () => Promise<boolean>;
  verifier: {
    verify(authorization: string | undefined): Promise<Identity>;
  };
  principals: PrincipalStore;
  profiles: {
    refreshIfStale(principal: ProfileSubject, authorization: string): void;
  };
  virtualKeys: { lookup(principalId: string): Promise<string> };
}

/** What a route handler gets once the caller, the user's token and the principal have all been checked. */
interface RouteContext {
  caller: Caller;
  principal: Principal;
  /** The user's own Authorization header, for handlers that pass it on. */
  authorization: string;
  params: Record<string, string>;
}

export interface Route {
  /** `METHOD path` with `{name}` for one path segment; the same form as CALLER_ROUTES in auth.ts. */
  key: string;
  handle(context: RouteContext, deps: Deps): Promise<unknown>;
}

/**
 * Routes implemented so far. The rest of docs/phase4-api.md §3 stays 404 until its work package ships, even
 * though auth.ts already lists the callers' permissions for it.
 */
const ROUTES: readonly Route[] = [
  {
    key: "GET /internal/virtual-key",
    handle: async (context, deps) => ({
      virtualKey: await deps.virtualKeys.lookup(context.principal.id),
    }),
  },
];

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Path parameter validation (docs/phase4-api.md §1): a value that doesn't fit its pattern is a 404. */
const PARAM_PATTERNS: Record<string, RegExp> = {
  connector: CONNECTOR_ID_PATTERN,
  id: UUID_PATTERN,
};

/** Finds the route for a raw request target path; undefined when none matches or a parameter is malformed. */
export function matchRoute(
  method: string,
  pathname: string,
  routes: readonly Route[] = ROUTES,
): { route: Route; params: Record<string, string> } | undefined {
  const segments = pathname.split("/");
  for (const route of routes) {
    const [routeMethod, routePath = ""] = route.key.split(" ");
    if (routeMethod !== method) continue;
    const pattern = routePath.split("/");
    if (pattern.length !== segments.length) continue;
    const params: Record<string, string> = {};
    const fits = pattern.every((part, i) => {
      const segment = segments[i] ?? "";
      const name = /^\{(\w+)\}$/.exec(part)?.[1];
      if (!name) return part === segment;
      if (!PARAM_PATTERNS[name]?.test(segment)) return false;
      params[name] = segment;
      return true;
    });
    if (fits) return { route, params };
  }
  return undefined;
}

/**
 * Builds the request handler. GET /healthz is open; every other route needs a known service token, a route that
 * token may use, and a valid user JWT, in that order, and every failure before the last is the same 404.
 * Errors leave as the JSON envelope with a `reason` (docs/phase4-api.md §1).
 */
export function createHandler(
  deps: Deps,
): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  return async (req, res) => {
    const requestId = randomUUID();
    const startedAt = performance.now();
    // Matched on the raw request target, not a parsed URL: `new URL` reads `//x/healthz` as `/healthz`.
    const pathname = (req.url ?? "/").split("?", 1)[0] ?? "/";
    const method = req.method ?? "";
    let status = 500;
    let principalId: string | undefined;
    try {
      if (method === "GET" && pathname === "/healthz") {
        const dbOk = await deps.dbHealthy();
        status = 200;
        sendJson(res, status, {
          status: "ok",
          version: deps.config.version,
          db: dbOk ? "ok" : "unavailable",
        });
        return;
      }

      const caller = identifyCaller(
        header(req, "x-samu-service-token"),
        deps.config.serviceTokens,
      );
      const match = matchRoute(method, pathname);
      if (!match || !callerMayUse(caller, match.route.key))
        throw new HttpError(404, "Not found");

      const authorization = header(req, "authorization");
      const identity = await deps.verifier.verify(authorization);
      const principal = await deps.principals.upsertBySubject(identity.subject);
      principalId = principal.id;
      // `authorization` is defined here: verify() rejects a missing header.
      deps.profiles.refreshIfStale(principal, authorization as string);

      const body = await match.route.handle(
        {
          caller,
          principal,
          authorization: authorization as string,
          params: match.params,
        },
        deps,
      );
      status = 200;
      sendJson(res, status, body);
    } catch (e) {
      const error = toHttpError(e, requestId);
      status = error.status;
      sendError(res, error);
    } finally {
      log("request", {
        requestId,
        method,
        path: pathname,
        status,
        principalId,
        latencyMs: Math.round(performance.now() - startedAt),
      });
    }
  };
}

function header(req: IncomingMessage, name: string): string | undefined {
  const value = req.headers[name];
  return typeof value === "string" ? value : undefined;
}

function toHttpError(e: unknown, requestId: string): HttpError {
  if (e instanceof HttpError) return e;
  if (e instanceof BifrostError) {
    log("bifrost_error", {
      requestId,
      operation: e.operation,
      status: e.status,
      error: e.message,
    });
    return new HttpError(
      502,
      "Model gateway unavailable",
      {},
      "bifrost_unavailable",
    );
  }
  log("unhandled_error", {
    requestId,
    error: e instanceof Error ? e.stack : String(e),
  });
  return new HttpError(500, "Internal error");
}

function sendError(res: ServerResponse, error: HttpError): void {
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
