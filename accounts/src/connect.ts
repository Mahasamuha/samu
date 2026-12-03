import { createHash } from "node:crypto";
import { HttpError, log } from "@samu/server-kit";
import { getConnector } from "./catalog.js";
import {
  ConnectFailure,
  newState,
  type ConnectFailureReason,
  type OAuthProvider,
  type TokenSet,
} from "./oauth.js";
import type { OAuthConnections } from "./oauthConnections.js";

/** A pending flow lasts ten minutes (docs/phase4-api.md §2). */
export const PENDING_TTL_MS = 10 * 60_000;

/** Longest accepted value of a finish parameter, `state` excepted. */
const MAX_PARAM_LENGTH = 2048;
const MAX_STATE_LENGTH = 256;

export interface NewPending {
  stateHash: Buffer;
  principalId: string;
  connectorId: string;
  /** PKCE verifier; sealed by the store. */
  verifier: string;
  issuer: string;
  /** Discovery's `issParameterSupported` at start. */
  issRequired: boolean;
  tokenEndpoint: string;
  resource: string;
  revocationEndpoint: string | null;
  expiresAt: Date;
}

/** A pending flow claimed by its state, with the verifier decrypted. */
export type ClaimedPending = Omit<NewPending, "stateHash" | "expiresAt">;

/** The connection written by a successful finish. */
export interface NewConnection {
  principalId: string;
  connectorId: string;
  tokens: TokenSet;
  issuer: string;
  tokenEndpoint: string;
  resource: string;
  clientId: string;
  revocationEndpoint: string | null;
}

export interface ConnectStore {
  insertPending(pending: NewPending): Promise<void>;
  /**
   * Marks the flow used and returns it, in one statement (`UPDATE … WHERE "UsedAt" IS NULL AND "ExpiresAt" > now
   * RETURNING`), so a state can be claimed once. Undefined for an unknown, used or expired state.
   */
  claimPending(
    stateHash: Buffer,
    now: Date,
  ): Promise<ClaimedPending | undefined>;
  /**
   * Inserts the connection as `active`, or replaces the principal's existing one for the connector (same row id).
   * Returns what the replaced connection held, so its refresh token can be revoked.
   */
  saveConnection(connection: NewConnection): Promise<
    | {
        issuer: string;
        revocationEndpoint: string | null;
        refreshToken: string | undefined;
        accessToken: string;
      }
    | undefined
  >;
}

export interface ConnectServiceDeps {
  store: ConnectStore;
  oauth: OAuthProvider;
  /** Revokes a replaced connection's tokens, quietly. */
  connections: Pick<OAuthConnections, "revokeQuietly">;
  /** Upstream MCP URLs by the env var name a catalog entry names. */
  upstreamUrls: Readonly<Record<string, string | undefined>>;
  now?: () => number;
}

export type FinishReason = ConnectFailureReason | "invalid_state";

/** Starts OAuth connect flows and completes them when the app hands back the authorization response. */
export class ConnectService {
  private readonly now: () => number;

  constructor(private readonly deps: ConnectServiceDeps) {
    this.now = deps.now ?? Date.now;
  }

  /**
   * Discovers the upstream server, records a pending flow bound to the principal and connector, and returns the
   * URL to open in the browser.
   * @throws HttpError 404 `unknown_connector`, 409 `wrong_auth_kind` or `connector_unavailable`, 502 `upstream_discovery_failed`.
   */
  async start(
    principalId: string,
    connectorId: string,
  ): Promise<{ authorizationUrl: string }> {
    const connector = getConnector(connectorId);
    if (!connector)
      throw new HttpError(404, "Unknown connector", {}, "unknown_connector");
    if (connector.auth.kind !== "oauth_mcp")
      throw new HttpError(
        409,
        "This connector is not connected with a sign-in",
        {},
        "wrong_auth_kind",
      );
    const upstreamUrl = this.deps.upstreamUrls[connector.auth.upstreamUrlEnv];
    if (!upstreamUrl)
      throw new HttpError(
        409,
        "This connector is not available",
        {},
        "connector_unavailable",
      );

    const discovery = await this.deps.oauth.discover(upstreamUrl);
    const { verifier, challenge } = await this.deps.oauth.newPkce();
    const state = newState();
    await this.deps.store.insertPending({
      stateHash: hashState(state),
      principalId,
      connectorId: connector.id,
      verifier,
      issuer: discovery.issuer,
      issRequired: discovery.issParameterSupported,
      tokenEndpoint: discovery.tokenEndpoint,
      resource: upstreamUrl,
      revocationEndpoint: discovery.revocationEndpoint,
      expiresAt: new Date(this.now() + PENDING_TTL_MS),
    });
    log("connect_started", { principalId, connector: connector.id });
    return {
      authorizationUrl: this.deps.oauth.authorizationUrl(discovery, {
        scopes: connector.auth.scopes,
        state,
        challenge,
        resource: upstreamUrl,
      }),
    };
  }

  /**
   * Completes a flow from the app's redirect. The state is claimed first, in one statement; everything after
   * that, success or not, leaves it used. A state that belongs to another principal or connector is
   * `invalid_state`, but is used up all the same. Failures are logged here.
   * @throws HttpError 400 `invalid_body` for a body that isn't a state and optional string parameters; 400
   *   `invalid_state`, `authorization_denied` or `issuer_mismatch`, 502 `token_exchange_failed` (`finishError`).
   */
  async finish(
    callerId: string,
    connectorId: string,
    body: unknown,
  ): Promise<void> {
    const params = parseFinish(body);
    const pending = await this.deps.store.claimPending(
      hashState(params.state),
      new Date(this.now()),
    );
    if (!pending) this.fail("invalid_state", callerId, connectorId);
    if (pending.principalId !== callerId || pending.connectorId !== connectorId)
      this.fail("invalid_state", callerId, connectorId);

    const principalId = callerId;
    const connector = getConnector(pending.connectorId);
    const upstreamUrl =
      connector?.auth.kind === "oauth_mcp"
        ? this.deps.upstreamUrls[connector.auth.upstreamUrlEnv]
        : undefined;
    // The catalog or the configured upstream changed under a running flow.
    if (!connector || upstreamUrl !== pending.resource)
      this.fail("invalid_state", principalId, pending.connectorId);

    let replaced: Awaited<ReturnType<ConnectStore["saveConnection"]>>;
    try {
      const tokens = await this.deps.oauth.exchange(
        {
          issuer: pending.issuer,
          tokenEndpoint: pending.tokenEndpoint,
          resource: pending.resource,
          verifier: pending.verifier,
          issRequired: pending.issRequired,
        },
        params.state,
        params,
      );
      replaced = await this.deps.store.saveConnection({
        principalId,
        connectorId: connector.id,
        tokens,
        issuer: pending.issuer,
        tokenEndpoint: pending.tokenEndpoint,
        resource: pending.resource,
        clientId: this.deps.oauth.clientId,
        revocationEndpoint: pending.revocationEndpoint,
      });
    } catch (e) {
      if (e instanceof HttpError) throw e;
      if (e instanceof ConnectFailure)
        this.fail(e.reason, principalId, connector.id);
      log("connect_failed", {
        principalId,
        connector: connector.id,
        reason: "token_exchange_failed",
        error: e instanceof Error ? e.name : "unknown error",
      });
      throw finishError("token_exchange_failed");
    }
    // The old connection's token is useless to Samu now; ask the server to forget it.
    if (replaced)
      await this.deps.connections.revokeQuietly(replaced, principalId);
    log("connect_completed", {
      principalId,
      connector: connector.id,
      replaced: replaced !== undefined,
    });
  }

  private fail(
    reason: FinishReason,
    principalId: string,
    connector: string,
  ): never {
    log("connect_failed", { principalId, connector, reason });
    throw finishError(reason);
  }
}

function hashState(state: string): Buffer {
  return createHash("sha256").update(state, "utf8").digest();
}

interface FinishParams {
  state: string;
  code?: string;
  error?: string;
  iss?: string;
}

function parseFinish(body: unknown): FinishParams {
  const input = body as Record<string, unknown>;
  const read = (
    name: string,
    required: boolean,
    max = MAX_PARAM_LENGTH,
  ): string | undefined => {
    const value = input[name];
    if (value === undefined && !required) return undefined;
    if (typeof value !== "string" || value === "" || value.length > max)
      throw new HttpError(400, `${name} is missing or invalid`);
    return value;
  };
  const params: FinishParams = {
    state: read("state", true, MAX_STATE_LENGTH) as string,
  };
  for (const name of ["code", "error", "iss"] as const) {
    const value = read(name, false);
    if (value !== undefined) params[name] = value;
  }
  return params;
}

const FINISH_ERRORS: Record<FinishReason, [number, string]> = {
  invalid_state: [400, "This sign-in is unknown, used or expired"],
  authorization_denied: [400, "The sign-in was declined"],
  issuer_mismatch: [400, "The sign-in answer came from the wrong server"],
  token_exchange_failed: [502, "The sign-in could not be completed"],
};

/** The error envelope for a failed finish (docs/phase4-api.md §6). */
export function finishError(reason: FinishReason): HttpError {
  const [status, message] = FINISH_ERRORS[reason];
  return new HttpError(status, message, {}, reason);
}
