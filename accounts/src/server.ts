import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  CONNECTOR_ID_PATTERN,
  header,
  HttpError,
  log,
  matchRoute,
  parseJsonObject,
  pathname as requestPath,
  readBody,
  respondWithError,
  SERVICE_TOKEN_HEADER,
  sendJson,
  UUID_PATTERN,
  type Identity,
} from "@samu/server-kit";
import { callerMayUse, identifyCaller } from "./auth.js";
import { BifrostError } from "./bifrost.js";
import type { Config } from "./config.js";
import type { ConnectService } from "./connect.js";
import type { CredentialService } from "./credentials.js";
import type { GrantService } from "./grants.js";
import type { Principal, PrincipalStore } from "./principals.js";
import type { SigningKeyService } from "./signingKeys.js";
import type { ProfileSubject } from "./userinfo.js";
import { bifrostUnavailable } from "./virtualKeys.js";

export interface Deps {
  config: Pick<Config, "version" | "serviceTokens">;
  /** Database status for /healthz. Must not throw; false means unavailable. */
  dbHealthy: () => Promise<boolean>;
  verifier: {
    verify(authorization: string | undefined): Promise<Identity>;
  };
  /** Verifies the internal token on the MCP and summarizer callers' routes (docs/phase4-api.md §3.3). */
  internalVerifier: {
    verify(authorization: string | undefined): Promise<Identity>;
  };
  principals: PrincipalStore;
  profiles: {
    refreshIfStale(principal: ProfileSubject, authorization: string): void;
  };
  virtualKeys: { lookup(principalId: string): Promise<string> };
  credentials: Pick<
    CredentialService,
    "listConnectors" | "put" | "remove" | "resolve" | "needsReconnect"
  >;
  grants: Pick<GrantService, "list" | "create" | "revoke">;
  connect: Pick<ConnectService, "start" | "finish">;
  signingKeys: Pick<SigningKeyService, "sign" | "publicKeys">;
}

/** Largest request body: four 4096-character fields fit with room to spare. */
const MAX_BODY_BYTES = 64 * 1024;

/** What every route handler gets. */
interface BaseContext {
  params: Record<string, string>;
  /** The parsed JSON object, for routes that declare `body: true`. */
  body: unknown;
}

/** A route for the gateway: the user's JWT is verified and the principal created or touched. */
interface UserContext extends BaseContext {
  principal: Principal;
  /** The user's own Authorization header, for handlers that pass it on. */
  authorization: string;
}

/** A route for MCP or the summarizer: the principal comes from the internal token and must already exist. */
interface InternalContext extends BaseContext {
  principal: Principal;
}

/** Returned by a handler to answer 204 with no body. */
export const NO_CONTENT = Symbol("no content");

/** Returned by a handler to answer 201 with `body`. */
export class Created {
  constructor(readonly body: unknown) {}
}

interface RouteBase {
  /** `METHOD path` with `{name}` for one path segment; the same form as CALLER_ROUTES in auth.ts. */
  key: string;
  /** The route reads a JSON object body. */
  body?: true;
}

export interface UserRoute extends RouteBase {
  auth: "user";
  handle(context: UserContext, deps: Deps): Promise<unknown>;
}

export interface InternalRoute extends RouteBase {
  auth: "internal";
  handle(context: InternalContext, deps: Deps): Promise<unknown>;
}

/** Needs only the service token. */
export interface ServiceRoute extends RouteBase {
  auth: "service";
  handle(context: BaseContext, deps: Deps): Promise<unknown>;
}

export type Route = UserRoute | InternalRoute | ServiceRoute;

/**
 * Routes implemented so far. The rest of docs/phase4-api.md §3 stays 404 until its work package ships, even
 * though auth.ts already lists the callers' permissions for it.
 */
export const ROUTES: readonly Route[] = [
  {
    key: "GET /internal/virtual-key",
    auth: "user",
    handle: async (context, deps) => ({
      virtualKey: await deps.virtualKeys.lookup(context.principal.id),
    }),
  },
  {
    key: "POST /internal/token-exchange",
    auth: "user",
    handle: async (context, deps) => {
      const { token, expiresAt } = await deps.signingKeys.sign(
        context.principal.subject,
      );
      return { token, expiresAt: expiresAt.toISOString() };
    },
  },
  {
    key: "GET /connectors",
    auth: "user",
    handle: async (context, deps) => ({
      connectors: await deps.credentials.listConnectors(context.principal.id),
    }),
  },
  {
    key: "PUT /credentials/{connector}",
    auth: "user",
    body: true,
    handle: (context, deps) =>
      deps.credentials.put(
        context.principal.id,
        context.params.connector as string,
        context.body,
      ),
  },
  {
    key: "DELETE /credentials/{connector}",
    auth: "user",
    handle: async (context, deps) => {
      await deps.credentials.remove(
        context.principal.id,
        context.params.connector as string,
      );
      return NO_CONTENT;
    },
  },
  {
    key: "GET /grants",
    auth: "user",
    handle: (context, deps) => deps.grants.list(context.principal.id),
  },
  {
    key: "POST /grants",
    auth: "user",
    body: true,
    handle: async (context, deps) =>
      new Created(await deps.grants.create(context.principal.id, context.body)),
  },
  {
    key: "DELETE /grants/{grantId}",
    auth: "user",
    handle: async (context, deps) => {
      await deps.grants.revoke(
        context.principal.id,
        context.params.grantId as string,
      );
      return NO_CONTENT;
    },
  },
  {
    key: "POST /connect/{connector}/start",
    auth: "user",
    handle: (context, deps) =>
      deps.connect.start(
        context.principal.id,
        context.params.connector as string,
      ),
  },
  {
    key: "POST /connect/{connector}/finish",
    auth: "user",
    body: true,
    handle: async (context, deps) => {
      await deps.connect.finish(
        context.principal.id,
        context.params.connector as string,
        context.body,
      );
      return { status: "ok" };
    },
  },
  {
    // The summarizer's own route (docs/phase4-api.md §3.4): same lookup as the gateway's, billed to the asking person.
    key: "GET /internal/summarizer/virtual-key",
    auth: "internal",
    handle: async (context, deps) => ({
      virtualKey: await deps.virtualKeys.lookup(context.principal.id),
    }),
  },
  {
    key: "GET /internal/signing-keys",
    auth: "service",
    handle: async (_context, deps) => ({
      keys: (await deps.signingKeys.publicKeys()).map((key) => ({
        ...key.jwk,
        kid: key.kid,
        notBefore: key.notBefore.toISOString(),
        expiresAt: key.expiresAt.toISOString(),
      })),
    }),
  },
  {
    key: "POST /internal/resolve",
    auth: "internal",
    body: true,
    handle: (context, deps) =>
      deps.credentials.resolve(
        context.principal.id,
        requestedConnectors(context.body),
      ),
  },
  {
    key: "POST /internal/connections/{connector}/needs-reconnect",
    auth: "internal",
    handle: async (context, deps) => {
      await deps.credentials.needsReconnect(
        context.principal.id,
        context.params.connector as string,
      );
      return NO_CONTENT;
    },
  },
];

/** The optional `connectors` list of a resolve request. */
function requestedConnectors(body: unknown): string[] | undefined {
  const { connectors } = body as { connectors?: unknown };
  if (connectors === undefined) return undefined;
  if (
    !Array.isArray(connectors) ||
    !connectors.every((id) => typeof id === "string")
  )
    throw new HttpError(400, "connectors must be a list of connector ids");
  return connectors;
}

/** Path parameter validation (docs/phase4-api.md §1): a value that doesn't fit its pattern is a 404. */
const PARAM_PATTERNS: Record<string, RegExp> = {
  connector: CONNECTOR_ID_PATTERN,
  grantId: UUID_PATTERN,
};

/** Finds the route for a raw request target path; undefined when none matches or a parameter is malformed. */
export function findRoute(
  method: string,
  pathname: string,
  routes: readonly Route[] = ROUTES,
): { route: Route; params: Record<string, string> } | undefined {
  return matchRoute(method, pathname, routes, PARAM_PATTERNS);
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
    const pathname = requestPath(req);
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
        header(req, SERVICE_TOKEN_HEADER),
        deps.config.serviceTokens,
      );
      const match = findRoute(method, pathname);
      if (!match || !callerMayUse(caller, match.route.key))
        throw new HttpError(404, "Not found");

      const authorization = header(req, "authorization");
      const { route } = match;

      let principal: Principal | undefined;
      if (route.auth === "user") {
        const identity = await deps.verifier.verify(authorization);
        principal = await deps.principals.upsertBySubject(identity.subject);
        principalId = principal.id;
        // `authorization` is defined here: verify() rejects a missing header.
        deps.profiles.refreshIfStale(principal, authorization as string);
      } else if (route.auth === "internal") {
        const identity = await deps.internalVerifier.verify(authorization);
        // Looked up, not created: the gateway's token exchange created the principal for this subject.
        principal = await deps.principals.findBySubject(identity.subject);
        if (!principal) throw new HttpError(401, "Invalid token");
        principalId = principal.id;
      }

      const body = route.body
        ? parseJsonObject(await readBody(req, MAX_BODY_BYTES))
        : undefined;
      const base = { params: match.params, body };
      let result: unknown;
      if (route.auth === "user")
        result = await route.handle(
          {
            ...base,
            principal: principal as Principal,
            authorization: authorization as string,
          },
          deps,
        );
      else if (route.auth === "internal")
        result = await route.handle(
          { ...base, principal: principal as Principal },
          deps,
        );
      else result = await route.handle(base, deps);

      if (result === NO_CONTENT) {
        status = 204;
        res.writeHead(status, { "cache-control": "no-store" });
        res.end();
      } else if (result instanceof Created) {
        status = 201;
        sendJson(res, status, result.body);
      } else {
        status = 200;
        sendJson(res, status, result);
      }
    } catch (e) {
      status = respondWithError(
        res,
        e instanceof BifrostError ? bifrostFailure(e, requestId) : e,
        { requestId },
      );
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

/** Logs what Bifrost said (already redacted) and answers with the generic 502. */
function bifrostFailure(e: BifrostError, requestId: string): HttpError {
  log("bifrost_error", {
    requestId,
    operation: e.operation,
    status: e.status,
    error: e.message,
  });
  return bifrostUnavailable();
}
