import { timingSafeEqual } from "node:crypto";
import { HttpError } from "@samu/server-kit";
import type { Config } from "./config.js";

export type Caller = "gateway" | "mcp" | "summarizer";

/**
 * Which internal routes each caller may use (docs/phase4-api.md §3.1, §3.2, §3.4). Keys are `METHOD path`, with
 * `{name}` standing for one path segment. A route outside the caller's set is a 404, the same as an unknown one.
 */
export const CALLER_ROUTES: Record<Caller, readonly string[]> = {
  gateway: [
    "GET /connectors",
    "PUT /credentials/{connector}",
    "DELETE /credentials/{connector}",
    "GET /grants",
    "POST /grants",
    "DELETE /grants/{grantId}",
    "POST /connect/{connector}/start",
    "POST /connect/{connector}/finish",
    "GET /internal/virtual-key",
    "POST /internal/token-exchange",
  ],
  mcp: [
    "GET /internal/signing-keys",
    "POST /internal/resolve",
    "POST /internal/connections/{connector}/needs-reconnect",
  ],
  summarizer: [
    "GET /internal/summarizer/virtual-key",
    "GET /internal/signing-keys",
  ],
};

/** Callers in the order their tokens are compared. */
const CALLERS = ["gateway", "mcp", "summarizer"] as const;

/** True when `caller` may use the route; `routeKey` is `METHOD path` in the same `{name}` form as CALLER_ROUTES. */
export function callerMayUse(caller: Caller, routeKey: string): boolean {
  return CALLER_ROUTES[caller].includes(routeKey);
}

/**
 * Identifies the calling service from the `x-samu-service-token` header.
 * Every token is always compared, in constant time, so timing reveals neither which caller matched nor
 * how much of a guess was right. A missing or unknown token is a 404, indistinguishable from an unknown route.
 */
export function identifyCaller(
  header: string | undefined,
  tokens: Config["serviceTokens"],
): Caller {
  // A caller without a token (the optional summarizer) doesn't exist: nothing can match it.
  const matches = CALLERS.map((caller) => {
    const expected = tokens[caller];
    return expected !== undefined && tokenMatches(header, expected);
  });
  const index = matches.indexOf(true);
  if (index !== -1) return CALLERS[index] as Caller;
  throw new HttpError(404, "Not found");
}

function tokenMatches(
  presented: string | undefined,
  expected: string,
): boolean {
  const a = Buffer.from(presented ?? "", "utf8");
  const b = Buffer.from(expected, "utf8");
  // timingSafeEqual needs equal lengths; comparing against itself on a mismatch keeps the work constant.
  const sameLength = a.length === b.length;
  const equal = timingSafeEqual(sameLength ? a : b, b);
  return sameLength && equal && presented !== undefined;
}
