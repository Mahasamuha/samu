import { randomBytes } from "node:crypto";
import { APP_REDIRECT_URI, HttpError, log } from "@samu/server-kit";
import * as oauth from "oauth4webapi";

/** What discovery learned about an upstream MCP server's authorization server (docs/phase4-api.md §2). */
export interface Discovery {
  /** The authorization server's `issuer`, equal to the URL its metadata was fetched from. */
  issuer: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  /** Null when the server advertises none. */
  revocationEndpoint: string | null;
  /** The server's `authorization_response_iss_parameter_supported` (RFC 9207): then an authorization response without `iss` is refused. */
  issParameterSupported: boolean;
}

/** The part of a stored flow or connection needed to talk to the token endpoint again. */
export interface Endpoints {
  issuer: string;
  tokenEndpoint: string;
  resource: string;
}

/** What the token endpoint returned. */
export interface TokenSet {
  accessToken: string;
  /** Absent when the server issued none (or, on refresh, did not rotate it). */
  refreshToken: string | undefined;
  scope: string | undefined;
  /** Null when the server gave no `expires_in`. */
  expiresAt: Date | null;
}

/** Why a finish failed; the reasons of docs/phase4-api.md §3.1 other than `invalid_state`. */
export type ConnectFailureReason =
  "authorization_denied" | "token_exchange_failed" | "issuer_mismatch";

export class ConnectFailure extends Error {
  constructor(readonly reason: ConnectFailureReason) {
    super(reason);
    this.name = "ConnectFailure";
  }
}

/** The authorization server answered a refresh with `invalid_grant`: the refresh token is dead. */
export class RefreshRejected extends Error {
  constructor(readonly error: string) {
    super(`refresh rejected: ${error}`);
    this.name = "RefreshRejected";
  }
}

/** The OAuth operations the services need; `OAuthClient` is the real one, tests use fakes. */
export interface OAuthProvider {
  /** The OAuth `client_id`: the URL of the client metadata document. */
  readonly clientId: string;
  /**
   * @throws HttpError 502 `upstream_discovery_failed`.
   */
  discover(upstreamUrl: string): Promise<Discovery>;
  /** A fresh PKCE verifier and its S256 challenge. */
  newPkce(): Promise<{ verifier: string; challenge: string }>;
  authorizationUrl(
    discovery: Discovery,
    request: {
      scopes: readonly string[];
      state: string;
      challenge: string;
      resource: string;
    },
  ): string;
  /**
   * Checks the authorization response (RFC 9207 `iss`, `error`) and exchanges its code.
   * @param flow.issRequired Whether a response without `iss` is refused; a present `iss` must always equal the issuer.
   * @param params The authorization response's `code`, `error` and `iss`; `state` was matched by the caller already.
   * @throws ConnectFailure
   */
  exchange(
    flow: Endpoints & { verifier: string; issRequired: boolean },
    state: string,
    params: { code?: string; error?: string; iss?: string },
  ): Promise<TokenSet>;
  /**
   * @throws RefreshRejected on `invalid_grant`; any other error means "try again later".
   */
  refresh(connection: Endpoints, refreshToken: string): Promise<TokenSet>;
  /** Revokes a token (RFC 7009). Throws on failure; callers treat that as non-fatal. */
  revoke(
    connection: Pick<Endpoints, "issuer"> & { revocationEndpoint: string },
    token: string,
    kind: "refresh_token" | "access_token",
  ): Promise<void>;
}

export interface OAuthClientOptions {
  /** The client metadata document URL (docs/phase4-api.md §2); also the `client_id`. */
  clientId: string;
  fetchFn?: typeof fetch;
  timeoutMs?: number;
  maxBodyBytes?: number;
}

const DEFAULT_TIMEOUT_MS = 5_000;
const DEFAULT_MAX_BODY_BYTES = 256 * 1024;
/** Statuses a Response may not carry a body with. */
const NO_BODY_STATUSES = new Set([101, 204, 205, 304]);

/**
 * A fetch for URLs that came out of someone else's metadata. Accounts shares a network with Bifrost's admin
 * API, so the discovered URLs must never reach a plaintext internal service: https only, redirects are never
 * followed, every request has a timeout and the body is capped.
 */
export function guardedFetch(
  fetchFn: typeof fetch,
  timeoutMs: number,
  maxBodyBytes: number,
): (url: string, init: RequestInit) => Promise<Response> {
  return async (url, init) => {
    if (new URL(url).protocol !== "https:")
      throw new Error("refusing a non-https URL");
    const timeout = AbortSignal.timeout(timeoutMs);
    const response = await fetchFn(url, {
      ...init,
      redirect: "manual",
      signal: init.signal ? AbortSignal.any([init.signal, timeout]) : timeout,
    });
    const headers = new Headers(response.headers);
    // A redirect is never followed, so its body is of no interest either.
    if (NO_BODY_STATUSES.has(response.status) || !response.body) {
      await response.body?.cancel();
      return new Response(null, { status: response.status, headers });
    }
    const body = await readCapped(response.body, maxBodyBytes);
    // The length of the original encoding no longer describes the body we hold.
    headers.delete("content-length");
    headers.delete("content-encoding");
    return new Response(body, { status: response.status, headers });
  };
}

async function readCapped(
  stream: ReadableStream<Uint8Array>,
  maxBytes: number,
): Promise<Buffer<ArrayBuffer>> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > maxBytes) {
      await reader.cancel();
      throw new Error("response body too large");
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

/** The oauth4webapi-based implementation (docs/phase4-plan.md §2). */
export class OAuthClient implements OAuthProvider {
  readonly clientId: string;
  private readonly client: oauth.Client;
  private readonly fetchOptions: {
    [oauth.customFetch]: (
      url: string,
      init: oauth.CustomFetchOptions<
        "GET" | "POST",
        URLSearchParams | undefined
      >,
    ) => Promise<Response>;
  };

  constructor(private readonly options: OAuthClientOptions) {
    this.clientId = options.clientId;
    this.client = {
      client_id: options.clientId,
      token_endpoint_auth_method: "none",
    };
    const guarded = guardedFetch(
      options.fetchFn ?? fetch,
      options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES,
    );
    this.fetchOptions = {
      [oauth.customFetch]: (url, init) =>
        guarded(url, {
          method: init.method,
          headers: init.headers,
          body: init.body,
          signal: init.signal,
        }),
    };
  }

  async discover(upstreamUrl: string): Promise<Discovery> {
    try {
      const resourceUrl = new URL(upstreamUrl);
      // The path-inserted well-known URL, and no fallback to the origin: the origin's document, if it
      // answers, describes a different resource.
      const resource = await oauth.processResourceDiscoveryResponse(
        resourceUrl,
        await oauth.resourceDiscoveryRequest(resourceUrl, this.fetchOptions),
      );
      const issuerUrl = httpsOrThrow(resource.authorization_servers?.[0]);
      const issuer = new URL(issuerUrl);
      const metadata = await oauth.processDiscoveryResponse(
        issuer,
        await oauth.discoveryRequest(issuer, {
          algorithm: "oauth2",
          ...this.fetchOptions,
        }),
      );
      if (!metadata.code_challenge_methods_supported?.includes("S256"))
        throw new Error("S256 not supported");
      return {
        // processDiscoveryResponse compared these as URLs; keep the server's own spelling.
        issuer: metadata.issuer,
        authorizationEndpoint: httpsOrThrow(metadata.authorization_endpoint),
        tokenEndpoint: httpsOrThrow(metadata.token_endpoint),
        revocationEndpoint: metadata.revocation_endpoint
          ? httpsOrThrow(metadata.revocation_endpoint)
          : null,
        issParameterSupported:
          metadata.authorization_response_iss_parameter_supported === true,
      };
    } catch (e) {
      log("oauth_discovery_failed", { error: describe(e) });
      throw new HttpError(
        502,
        "Could not discover the service's sign-in",
        {},
        "upstream_discovery_failed",
      );
    }
  }

  async newPkce(): Promise<{ verifier: string; challenge: string }> {
    const verifier = oauth.generateRandomCodeVerifier();
    return {
      verifier,
      challenge: await oauth.calculatePKCECodeChallenge(verifier),
    };
  }

  authorizationUrl(
    discovery: Discovery,
    request: {
      scopes: readonly string[];
      state: string;
      challenge: string;
      resource: string;
    },
  ): string {
    const url = new URL(discovery.authorizationEndpoint);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("client_id", this.options.clientId);
    url.searchParams.set("redirect_uri", APP_REDIRECT_URI);
    url.searchParams.set("scope", request.scopes.join(" "));
    url.searchParams.set("state", request.state);
    url.searchParams.set("code_challenge", request.challenge);
    url.searchParams.set("code_challenge_method", "S256");
    url.searchParams.set("resource", request.resource);
    return url.href;
  }

  async exchange(
    flow: Endpoints & { verifier: string; issRequired: boolean },
    state: string,
    params: { code?: string; error?: string; iss?: string },
  ): Promise<TokenSet> {
    if (params.error === undefined && params.code === undefined)
      throw new ConnectFailure("token_exchange_failed");
    const as = this.authorizationServer(flow, flow.issRequired);
    const response = new URLSearchParams({ state });
    for (const name of ["code", "error", "iss"] as const) {
      const value = params[name];
      if (value !== undefined) response.set(name, value);
    }

    let validated: URLSearchParams;
    try {
      validated = oauth.validateAuthResponse(as, this.client, response, state);
    } catch (e) {
      if (e instanceof oauth.AuthorizationResponseError)
        throw new ConnectFailure("authorization_denied");
      if (e instanceof oauth.OperationProcessingError)
        throw new ConnectFailure("issuer_mismatch");
      throw new ConnectFailure("token_exchange_failed");
    }
    try {
      const result = await oauth.processAuthorizationCodeResponse(
        as,
        this.client,
        await oauth.authorizationCodeGrantRequest(
          as,
          this.client,
          oauth.None(),
          validated,
          APP_REDIRECT_URI,
          flow.verifier,
          {
            additionalParameters: { resource: flow.resource },
            ...this.fetchOptions,
          },
        ),
      );
      return tokenSet(result);
    } catch (e) {
      log("oauth_exchange_failed", { error: describe(e) });
      throw new ConnectFailure("token_exchange_failed");
    }
  }

  async refresh(
    connection: Endpoints,
    refreshToken: string,
  ): Promise<TokenSet> {
    const as = this.authorizationServer(connection);
    try {
      const result = await oauth.processRefreshTokenResponse(
        as,
        this.client,
        await oauth.refreshTokenGrantRequest(
          as,
          this.client,
          oauth.None(),
          refreshToken,
          {
            additionalParameters: { resource: connection.resource },
            ...this.fetchOptions,
          },
        ),
      );
      return tokenSet(result);
    } catch (e) {
      // Only `invalid_grant` says the refresh token is dead. Anything else (invalid_client, other 4xx, 429, 5xx,
      // a timeout, a garbled answer) says nothing about it, and the next request tries again.
      if (e instanceof oauth.ResponseBodyError && e.error === "invalid_grant")
        throw new RefreshRejected(e.error);
      throw e;
    }
  }

  async revoke(
    connection: Pick<Endpoints, "issuer"> & { revocationEndpoint: string },
    token: string,
    kind: "refresh_token" | "access_token",
  ): Promise<void> {
    const as: oauth.AuthorizationServer = {
      issuer: connection.issuer,
      revocation_endpoint: connection.revocationEndpoint,
    };
    await oauth.processRevocationResponse(
      await oauth.revocationRequest(as, this.client, oauth.None(), token, {
        additionalParameters: { token_type_hint: kind },
        ...this.fetchOptions,
      }),
    );
  }

  /** An `iss` that is present is always compared with the recorded issuer; `issRequired` also refuses its absence. */
  private authorizationServer(
    endpoints: Endpoints,
    issRequired = false,
  ): oauth.AuthorizationServer {
    return {
      issuer: endpoints.issuer,
      token_endpoint: endpoints.tokenEndpoint,
      authorization_response_iss_parameter_supported: issRequired,
    };
  }
}

function tokenSet(result: oauth.TokenEndpointResponse): TokenSet {
  return {
    accessToken: result.access_token,
    refreshToken: result.refresh_token,
    scope: result.scope,
    expiresAt:
      typeof result.expires_in === "number"
        ? new Date(Date.now() + result.expires_in * 1000)
        : null,
  };
}

function httpsOrThrow(value: string | undefined): string {
  if (!value || new URL(value).protocol !== "https:")
    throw new Error("metadata names a non-https URL");
  return value;
}

/** An error for the log: its class and message, which oauth4webapi writes without tokens or URLs of ours. */
function describe(e: unknown): string {
  return e instanceof Error ? `${e.name}: ${e.message}` : "unknown error";
}

/** A random state value: 32 bytes, base64url. */
export function newState(): string {
  return randomBytes(32).toString("base64url");
}
