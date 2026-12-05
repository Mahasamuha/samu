import { HttpError, log } from "@samu/server-kit";
import type { Connector } from "./catalog.js";
import {
  RefreshRejected,
  type Endpoints,
  type OAuthProvider,
  type TokenSet,
} from "./oauth.js";

/** An access token this close to expiry (or past it) is refreshed before it is handed out. */
export const REFRESH_WINDOW_MS = 60_000;

export type ConnectionStatus = "active" | "needs_reconnect";

/** A stored connection with its tokens decrypted. */
export interface ConnectionRecord extends Endpoints {
  id: string;
  ownerId: string;
  connectorId: string;
  status: ConnectionStatus;
  accessToken: string;
  refreshToken: string | undefined;
  scope: string | undefined;
  accessTokenExpiresAt: Date | null;
  clientId: string;
  revocationEndpoint: string | null;
  updatedAt: Date;
}

/** The reads and writes of one connection, inside a transaction holding its lock. */
export interface ConnectionTx {
  /** Re-reads the row; undefined when there is none (never made, or deleted in the meantime). */
  get(): Promise<ConnectionRecord | undefined>;
  /**
   * Stores a refreshed token set. A response without a refresh token keeps the stored one. `updatedAt` stays:
   * it means when the connection was set, not when its token last rotated.
   */
  saveTokens(tokens: TokenSet): Promise<void>;
  markNeedsReconnect(): Promise<void>;
  delete(): Promise<void>;
}

export interface OAuthConnectionStore {
  getConnection(
    principalId: string,
    connectorId: string,
  ): Promise<ConnectionRecord | undefined>;
  /** Status, upstream URL and last-change time of every connection the principal has; no secrets. */
  listConnections(principalId: string): Promise<
    Array<{
      connectorId: string;
      status: ConnectionStatus;
      resource: string;
      updatedAt: Date;
    }>
  >;
  /**
   * Runs `fn` in a transaction holding `pg_advisory_xact_lock` on a 64-bit hash of the principal and connector
   * (docs/phase4-api.md §8), so a refresh, a delete and a reconnect (`ConnectStore.saveConnection`, which takes
   * the same lock) of one connection run one after the other. The key is the pair, not the row id: a first
   * connection has no row to lock yet.
   */
  withConnectionLock<T>(
    principalId: string,
    connectorId: string,
    fn: (tx: ConnectionTx) => Promise<T>,
  ): Promise<T>;
}

/** One OAuth entry of the resolve response (docs/phase4-api.md §3.2). */
export interface ResolvedOAuth {
  credentialId: string;
  auth: "oauth_mcp";
  accessToken: string;
  upstreamUrl: string;
  capability: OAuthAuth["capability"];
  tools: OAuthAuth["tools"];
}

type OAuthAuth = Extract<Connector["auth"], { kind: "oauth_mcp" }>;

export interface OAuthConnectionsDeps {
  store: OAuthConnectionStore;
  oauth: OAuthProvider;
  now?: () => number;
}

/** Status, token refresh and deletion of OAuth connections. Tokens leave only through `resolve`. */
export class OAuthConnections {
  private readonly now: () => number;

  constructor(private readonly deps: OAuthConnectionsDeps) {
    this.now = deps.now ?? Date.now;
  }

  /**
   * The principal's own connections by connector id. A connection made against another upstream URL than the
   * one now configured is not reported: it is as good as none.
   * @param upstreamUrl The configured upstream URL of a connector, undefined when it has none.
   */
  async statuses(
    principalId: string,
    upstreamUrl: (connectorId: string) => string | undefined,
  ): Promise<Map<string, { status: ConnectionStatus; updatedAt: Date }>> {
    const rows = await this.deps.store.listConnections(principalId);
    return new Map(
      rows
        .filter((row) =>
          this.sameUpstream(row, principalId, upstreamUrl(row.connectorId)),
        )
        .map((row) => [row.connectorId, row] as const),
    );
  }

  /** An access token fit for use, or undefined when there is no usable connection. Never throws on upstream trouble. */
  async resolve(
    principalId: string,
    connector: Connector & { auth: OAuthAuth },
    upstreamUrl: string,
  ): Promise<ResolvedOAuth | undefined> {
    const record = await this.deps.store.getConnection(
      principalId,
      connector.id,
    );
    if (!record || record.status !== "active") return undefined;
    if (!this.sameUpstream(record, principalId, upstreamUrl)) return undefined;
    const fresh = this.isFresh(record)
      ? record
      : await this.refresh(principalId, connector.id);
    if (!fresh) return undefined;
    return {
      credentialId: fresh.id,
      auth: "oauth_mcp",
      accessToken: fresh.accessToken,
      upstreamUrl,
      capability: connector.auth.capability,
      tools: connector.auth.tools,
    };
  }

  /**
   * Revokes the refresh token upstream when possible, then deletes the connection, under the connection's lock so
   * that a refresh in flight can't write to it afterwards.
   * @throws HttpError 404 `no_credential`.
   */
  async remove(principalId: string, connectorId: string): Promise<void> {
    await this.deps.store.withConnectionLock(
      principalId,
      connectorId,
      async (tx) => {
        const record = await tx.get();
        if (!record)
          throw new HttpError(
            404,
            "No credential to delete",
            {},
            "no_credential",
          );
        await this.revokeQuietly(record, principalId);
        await tx.delete();
      },
    );
    log("credential_deleted", { principalId, connector: connectorId });
  }

  /**
   * Best-effort revocation of a connection's tokens upstream: the refresh token, else the access token. A failure
   * is logged and swallowed; it must never block a delete or a reconnect.
   */
  async revokeQuietly(
    record: Pick<
      ConnectionRecord,
      "issuer" | "revocationEndpoint" | "refreshToken" | "accessToken"
    >,
    principalId: string,
  ): Promise<void> {
    if (!record.revocationEndpoint) return;
    try {
      await this.deps.oauth.revoke(
        {
          issuer: record.issuer,
          revocationEndpoint: record.revocationEndpoint,
        },
        record.refreshToken ?? record.accessToken,
        record.refreshToken ? "refresh_token" : "access_token",
      );
    } catch (e) {
      log("oauth_revoke_failed", {
        principalId,
        error: e instanceof Error ? e.name : "unknown error",
      });
    }
  }

  /** False, with a warning, for a connection recorded against a different upstream URL than the configured one. */
  private sameUpstream(
    connection: { connectorId: string; resource: string },
    principalId: string,
    upstreamUrl: string | undefined,
  ): boolean {
    if (upstreamUrl === undefined || connection.resource === upstreamUrl)
      return true;
    log("oauth_resource_mismatch", {
      principalId,
      connector: connection.connectorId,
    });
    return false;
  }

  private isFresh(record: ConnectionRecord): boolean {
    // No expiry on record: the server gave none, so the token is used until upstream refuses it.
    return (
      record.accessTokenExpiresAt === null ||
      record.accessTokenExpiresAt.getTime() - this.now() > REFRESH_WINDOW_MS
    );
  }

  /**
   * Refreshes under the connection's lock and re-reads the row after taking it: a concurrent request may have
   * refreshed already (or the connection was replaced or deleted). Only `invalid_grant` marks the connection
   * `needs_reconnect`; any other failure leaves it alone. Either way the connector is left out of this response (undefined).
   */
  private async refresh(
    principalId: string,
    connectorId: string,
  ): Promise<ConnectionRecord | undefined> {
    try {
      return await this.deps.store.withConnectionLock(
        principalId,
        connectorId,
        async (tx) => {
          const record = await tx.get();
          if (!record || record.status !== "active") return undefined;
          if (this.isFresh(record)) return record;
          return this.refreshLocked(tx, record, principalId, connectorId);
        },
      );
    } catch (e) {
      logRefreshFailed(principalId, connectorId, e);
      return undefined;
    }
  }

  /**
   * The upstream rejected an access token handed out earlier (docs/phase4-api.md §3.2). One forced refresh, even
   * when the stored token looks fresh: success keeps the connection active, `invalid_grant` (or no refresh token to
   * try) marks it `needs_reconnect`, and any other failure changes nothing. Marking at once would break a connection
   * whose token a concurrent refresh just rotated. Never throws on upstream trouble.
   * @returns `needs_reconnect` when the connection is (now) dead or there is none; `active` when the refresh
   *   worked or failed for any other reason, so the caller may try again.
   */
  async needsReconnect(
    principalId: string,
    connectorId: string,
  ): Promise<ConnectionStatus> {
    try {
      return await this.deps.store.withConnectionLock(
        principalId,
        connectorId,
        async (tx): Promise<ConnectionStatus> => {
          const record = await tx.get();
          if (!record || record.status !== "active") return "needs_reconnect";
          const refreshed = await this.refreshLocked(
            tx,
            record,
            principalId,
            connectorId,
          );
          return refreshed ? "active" : "needs_reconnect";
        },
      );
    } catch (e) {
      logRefreshFailed(principalId, connectorId, e);
      return "active";
    }
  }

  /**
   * One refresh of an active connection, inside its lock: new tokens stored on success, the connection marked
   * `needs_reconnect` when there is no refresh token or the server refuses it with `invalid_grant`.
   * @throws Whatever else the refresh throws; the caller decides what that means.
   */
  private async refreshLocked(
    tx: ConnectionTx,
    record: ConnectionRecord,
    principalId: string,
    connectorId: string,
  ): Promise<ConnectionRecord | undefined> {
    if (!record.refreshToken) {
      await tx.markNeedsReconnect();
      log("oauth_needs_reconnect", {
        principalId,
        connector: connectorId,
        reason: "no_refresh_token",
      });
      return undefined;
    }
    try {
      const tokens = await this.deps.oauth.refresh(record, record.refreshToken);
      await tx.saveTokens(tokens);
      return {
        ...record,
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken ?? record.refreshToken,
        accessTokenExpiresAt: tokens.expiresAt,
      };
    } catch (e) {
      if (!(e instanceof RefreshRejected)) throw e;
      await tx.markNeedsReconnect();
      log("oauth_needs_reconnect", {
        principalId,
        connector: connectorId,
        reason: e.error,
      });
      return undefined;
    }
  }
}

function logRefreshFailed(
  principalId: string,
  connectorId: string,
  e: unknown,
): void {
  log("oauth_refresh_failed", {
    principalId,
    connector: connectorId,
    error: e instanceof Error ? e.name : "unknown error",
  });
}
