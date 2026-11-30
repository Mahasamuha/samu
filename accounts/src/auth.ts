import { timingSafeEqual } from "node:crypto";
import {
  createRemoteJWKSet,
  errors,
  jwtVerify,
  type JWTPayload,
  type JWTVerifyGetKey,
} from "jose";
import type { Config } from "./config.js";
import { HttpError } from "./errors.js";

// TokenVerifier is a copy of gateway/src/auth.ts (and of the copy in mcp/). Keep the three in sync: a fix to
// token validation belongs in all of them.

export interface Identity {
  subject: string;
}

// Asymmetric algorithms only; anything else in a token header is rejected.
const ALGORITHMS = [
  "RS256",
  "RS384",
  "RS512",
  "PS256",
  "ES256",
  "ES384",
  "EdDSA",
];

/**
 * Validates bearer tokens against the identity provider's JWKS: signature, iss, exp/nbf, and aud as one exact string.
 * The JWKS URL is discovered lazily so the gateway can start while the identity provider is down.
 */
export class TokenVerifier {
  private jwks: Promise<JWTVerifyGetKey> | undefined;

  constructor(
    private readonly config: Pick<Config, "issuerUrl" | "jwksUrl" | "audience">,
  ) {}

  async verify(authorization: string | undefined): Promise<Identity> {
    const token = /^Bearer\s+(\S+)$/i.exec(authorization ?? "")?.[1];
    if (!token)
      throw new HttpError(401, "Missing bearer token", {
        "www-authenticate": "Bearer",
      });

    const jwks = await this.getJwks();
    let payload: JWTPayload;
    try {
      // `audience` is deliberately not passed: jose accepts an aud ARRAY that merely contains the
      // expected value. aud is checked below as a single exact string instead.
      ({ payload } = await jwtVerify(token, jwks, {
        issuer: this.config.issuerUrl,
        algorithms: ALGORITHMS,
        clockTolerance: 30,
        requiredClaims: ["exp", "sub"],
      }));
    } catch (e) {
      if (isIdentityProviderFailure(e)) throw identityProviderUnavailable();
      if (e instanceof errors.JOSEError) throw invalidToken();
      throw e;
    }

    if (typeof payload.aud !== "string" || payload.aud !== this.config.audience)
      throw invalidToken();
    return { subject: payload.sub as string };
  }

  private getJwks(): Promise<JWTVerifyGetKey> {
    this.jwks ??= this.resolveJwksUrl()
      .then((jwksUrl) => createRemoteJWKSet(new URL(jwksUrl)))
      .catch((e: unknown) => {
        this.jwks = undefined; // retry discovery on the next request
        console.error(
          JSON.stringify({ event: "jwks_discovery_failed", error: String(e) }),
        );
        throw identityProviderUnavailable();
      });
    return this.jwks;
  }

  private async resolveJwksUrl(): Promise<string> {
    if (this.config.jwksUrl) return this.config.jwksUrl;
    const issuer = this.config.issuerUrl;
    const discoveryUrl = `${issuer.endsWith("/") ? issuer : `${issuer}/`}.well-known/openid-configuration`;
    const response = await fetch(discoveryUrl, {
      signal: AbortSignal.timeout(5_000),
    });
    if (!response.ok) throw new Error(`discovery returned ${response.status}`);
    const document = (await response.json()) as {
      issuer?: unknown;
      jwks_uri?: unknown;
    };
    if (document.issuer !== issuer)
      throw new Error(
        `discovery issuer ${String(document.issuer)} does not match ISSUER_URL`,
      );
    if (typeof document.jwks_uri !== "string")
      throw new Error("discovery document has no jwks_uri");
    // Signing keys come from here, so a plain-http (or unparseable) location is refused.
    if (
      !URL.canParse(document.jwks_uri) ||
      new URL(document.jwks_uri).protocol !== "https:"
    )
      throw new Error("discovery jwks_uri is not an https URL");
    return document.jwks_uri;
  }
}

/**
 * True when verification failed because the key set could not be fetched, not because of the token.
 * - JWKSTimeout / JWKSInvalid: jose's own classes for a slow or malformed key set.
 * - A bare JOSEError (code ERR_JOSE_GENERIC): jose throws this class directly only for a non-200 or non-JSON
 *   key set response (jwks/remote.js); every token problem uses a more specific subclass.
 * - A TypeError carrying a `cause`: how fetch reports a network failure (refused, DNS, reset). jose's own
 *   TypeErrors (bad options) have no cause, so programming errors still surface as 500.
 */
function isIdentityProviderFailure(e: unknown): boolean {
  if (e instanceof errors.JWKSTimeout || e instanceof errors.JWKSInvalid)
    return true;
  if (e instanceof errors.JOSEError) return e.code === "ERR_JOSE_GENERIC";
  return e instanceof TypeError && e.cause != null;
}

function identityProviderUnavailable(): HttpError {
  return new HttpError(
    503,
    "Identity provider unavailable",
    {},
    "identity_provider_unavailable",
  );
}

function invalidToken(): HttpError {
  return new HttpError(401, "Invalid token", {
    "www-authenticate": 'Bearer error="invalid_token"',
  });
}

export type Caller = "gateway" | "mcp";

/**
 * Which internal routes each caller may use (docs/phase4-api.md §3.1, §3.2). Keys are `METHOD path`, with
 * `{name}` standing for one path segment. A route outside the caller's set is a 404, the same as an unknown one.
 */
export const CALLER_ROUTES: Record<Caller, readonly string[]> = {
  gateway: [
    "GET /connectors",
    "PUT /credentials/{connector}",
    "DELETE /credentials/{connector}",
    "GET /grants",
    "POST /grants",
    "DELETE /grants/{id}",
    "POST /connect/{connector}/start",
    "GET /internal/virtual-key",
    "POST /internal/connect/callback",
  ],
  mcp: [
    "POST /internal/resolve",
    "POST /internal/connections/{connector}/needs-reconnect",
  ],
};

/** True when `caller` may use the route; `routeKey` is `METHOD path` in the same `{name}` form as CALLER_ROUTES. */
export function callerMayUse(caller: Caller, routeKey: string): boolean {
  return CALLER_ROUTES[caller].includes(routeKey);
}

/**
 * Identifies the calling service from the `x-samu-service-token` header.
 * Both tokens are always compared, in constant time, so timing reveals neither which caller matched nor
 * how much of a guess was right. A missing or unknown token is a 404, indistinguishable from an unknown route.
 */
export function identifyCaller(
  header: string | undefined,
  tokens: Config["serviceTokens"],
): Caller {
  const gateway = tokenMatches(header, tokens.gateway);
  const mcp = tokenMatches(header, tokens.mcp);
  if (gateway) return "gateway";
  if (mcp) return "mcp";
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
