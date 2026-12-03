import {
  CONNECTOR_ID_PATTERN,
  matchRoute,
  UUID_PATTERN,
  type KeyedRoute,
} from "@samu/server-kit";

/**
 * Where a route goes: Bifrost (through the filter), the MCP server, or the accounts service. `client_metadata`
 * is the one public route the gateway answers itself; it takes no token.
 */
export type RouteTarget = "llm" | "mcp" | "accounts" | "client_metadata";

export interface GatewayRoute extends KeyedRoute {
  target: RouteTarget;
  /** Also takes the stricter write limiter (docs/phase4-api.md §2). */
  write?: true;
  /** The request has no body worth reading: it isn't read or parsed, and none is forwarded. */
  noBody?: true;
}

/**
 * The gateway's public routes besides `GET /healthz`, as `METHOD path` with `{name}` for one path segment. This is
 * the allowlist from CLAUDE.md: anything not listed is a 404. A route is added deliberately, with a row in
 * docs/plan.md and, for `accounts` routes, an entry in accounts' `CALLER_ROUTES.gateway`.
 */
export const ROUTES: readonly GatewayRoute[] = [
  { key: "POST /v1/responses", target: "llm" },
  { key: "POST /mcp", target: "mcp" },
  { key: "GET /connectors", target: "accounts" },
  { key: "PUT /credentials/{connector}", target: "accounts", write: true },
  { key: "DELETE /credentials/{connector}", target: "accounts", write: true },
  { key: "GET /grants", target: "accounts" },
  { key: "POST /grants", target: "accounts", write: true },
  { key: "DELETE /grants/{grantId}", target: "accounts", write: true },
  {
    key: "POST /connect/{connector}/start",
    target: "accounts",
    write: true,
    noBody: true,
  },
  { key: "POST /connect/{connector}/finish", target: "accounts", write: true },
  { key: "GET /oauth/client-metadata.json", target: "client_metadata" },
];

/** Path parameters are validated before anything is forwarded (docs/phase4-api.md §1). */
const PARAM_PATTERNS: Record<string, RegExp> = {
  connector: CONNECTOR_ID_PATTERN,
  grantId: UUID_PATTERN,
};

/** The route for a request, matched on the raw request target's path; undefined for anything unlisted. */
export function findRoute(
  method: string,
  pathname: string,
  routes: readonly GatewayRoute[] = ROUTES,
): GatewayRoute | undefined {
  return matchRoute(method, pathname, routes, PARAM_PATTERNS)?.route;
}
