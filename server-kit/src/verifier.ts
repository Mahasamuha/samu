import {
  createRemoteJWKSet,
  errors,
  jwtVerify,
  type JWTPayload,
  type JWTVerifyGetKey,
} from "jose";
import { HttpError } from "./errors.js";
import { log } from "./log.js";
import { OidcDiscovery } from "./oidc.js";

export interface Identity {
  subject: string;
}

/** What the verifier needs to know about the identity provider and this service's audience. */
export interface VerifierConfig {
  /** Issuer exactly as it appears in the token's `iss` claim. */
  issuerUrl: string;
  /** If unset, discovered from the issuer's OpenID configuration. */
  jwksUrl: string | undefined;
  audience: string;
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
 * Validates identity-provider bearer tokens against its JWKS: signature, iss, exp/nbf, and aud as one exact string.
 * The JWKS URL is discovered lazily so a service can start while the identity provider is down; pass a shared
 * OidcDiscovery when another component (such as userinfo) needs the same discovery document.
 * Not for the services' own internal tokens, which have a different issuer and key source.
 */
export class TokenVerifier {
  private jwks: Promise<JWTVerifyGetKey> | undefined;

  constructor(
    private readonly config: VerifierConfig,
    private readonly discovery: OidcDiscovery = new OidcDiscovery({
      issuerUrl: config.issuerUrl,
    }),
  ) {}

  /**
   * @throws HttpError 401 for a missing or invalid token, 503 `identity_provider_unavailable` when the key set
   *   can't be fetched; anything else is a programming error and surfaces as is.
   */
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
    this.jwks ??= (
      this.config.jwksUrl
        ? Promise.resolve(this.config.jwksUrl)
        : this.discovery.jwksUri()
    )
      .then((jwksUrl) => createRemoteJWKSet(new URL(jwksUrl)))
      .catch((e: unknown) => {
        this.jwks = undefined; // retry discovery on the next request
        log("jwks_discovery_failed", {
          error: e instanceof Error ? e.message : "unknown error",
        });
        throw identityProviderUnavailable();
      });
    return this.jwks;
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
