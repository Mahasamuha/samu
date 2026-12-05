import { HttpError, log } from "@samu/server-kit";
import type { BifrostAdmin } from "./bifrost.js";
import {
  CATALOG,
  getConnector,
  isShareable,
  validateFields,
  type Connector,
  type Field,
} from "./catalog.js";
import type {
  ConnectionStatus,
  OAuthConnections,
  ResolvedOAuth,
} from "./oauthConnections.js";
import {
  resolveCredential,
  type Candidate,
  type GrantCandidate,
  type Resolution,
} from "./resolution.js";
import { ANTHROPIC, repinOrThrow } from "./virtualKeys.js";

/** A credential that could serve a principal: their own, or one granted to them (`grant` set). */
export interface CredentialRow {
  connectorId: string;
  credentialId: string;
  ownerId: string;
  ownerDisplayName: string | null;
  /** Bifrost provider key of an `anthropic` credential; null for other connectors. */
  bifrostProviderKeyId: string | null;
  updatedAt: Date;
  grant?: { id: string; granteeId: string | null; createdAt: Date };
}

/** The writes of a credential change, inside one transaction holding the owner's lock. */
export interface CredentialTx {
  getApiKeyCredential(
    principalId: string,
    connectorId: string,
  ): Promise<{ id: string; bifrostProviderKeyId: string | null } | undefined>;
  /** Inserts or replaces the principal's credential for the connector. The fields are encrypted by the store. */
  saveApiKeyCredential(
    principalId: string,
    connectorId: string,
    fields: Record<string, string>,
    bifrostProviderKeyId: string | null,
  ): Promise<{ id: string; updatedAt: Date }>;
  /** Deletes the principal's credential for the connector (its grants cascade). */
  deleteApiKeyCredential(
    principalId: string,
    connectorId: string,
  ): Promise<void>;
  /** The credential's owner, its explicit grantees, and every principal when a wildcard grant exists. */
  affectedPrincipalIds(credentialId: string): Promise<string[]>;
}

export interface CredentialStore {
  /** Runs `fn` in a transaction holding `pg_advisory_xact_lock` on the principal (docs/phase4-api.md §4). */
  withPrincipalLock<T>(
    principalId: string,
    fn: (tx: CredentialTx) => Promise<T>,
  ): Promise<T>;
  /**
   * Every API-key credential that could serve the principal for the connectors (all when omitted): their own and
   * those granted to them or to everyone.
   */
  candidates(
    principalId: string,
    connectorIds?: readonly string[],
  ): Promise<CredentialRow[]>;
  /** Decrypted fields by credential id; a credential deleted in the meantime is absent. */
  readFields(
    credentials: ReadonlyArray<{
      credentialId: string;
      ownerId: string;
      connectorId: string;
    }>,
  ): Promise<Map<string, Record<string, string>>>;
}

export type ConnectorStatus =
  "own" | "shared" | "available" | "unavailable" | "needs_reconnect";

/** One entry of `GET /connectors` (docs/phase4-api.md §2). */
export interface ConnectorView {
  id: string;
  name: string;
  auth: Connector["auth"]["kind"];
  shareable: boolean;
  fields?: Field[];
  status: ConnectorStatus;
  sharedBy: { displayName: string | null } | null;
  updatedAt: string | null;
}

/** One API-key entry of the resolve response. */
export interface ResolvedApiKey {
  credentialId: string;
  auth: "api_key";
  fields: Record<string, string>;
}

export type ResolvedCredential = ResolvedApiKey | ResolvedOAuth;

export interface CredentialServiceDeps {
  store: CredentialStore;
  bifrost: Pick<
    BifrostAdmin,
    "createProviderKey" | "updateProviderKey" | "deleteProviderKey"
  >;
  virtualKeys: { repin(principalIds: readonly string[]): Promise<void> };
  /** OAuth connections: statuses, resolution with token refresh, and deletion. */
  oauth: Pick<
    OAuthConnections,
    "statuses" | "resolve" | "remove" | "needsReconnect"
  >;
  /** Models a new Anthropic provider key may serve; the same list as the virtual keys' allowlist. */
  allowedModels: string[];
  /** Upstream MCP URLs by the env var name a catalog entry names; an unset one makes the connector unavailable. */
  upstreamUrls: Readonly<Record<string, string | undefined>>;
}

/**
 * Credential writes, statuses and resolution for API-key connectors. Values are write-only: nothing here returns
 * one except `resolve`, which only the MCP service may call, and nothing logs one.
 */
export class CredentialService {
  constructor(private readonly deps: CredentialServiceDeps) {}

  /** The catalog with the principal's status for each connector. */
  async listConnectors(principalId: string): Promise<ConnectorView[]> {
    const rows = await this.deps.store.candidates(principalId);
    const connections = await this.deps.oauth.statuses(principalId, (id) =>
      this.upstreamUrl(getConnector(id)),
    );
    return CATALOG.map((connector) => {
      const base = {
        id: connector.id,
        name: connector.name,
        auth: connector.auth.kind,
        shareable: isShareable(connector),
        ...(connector.auth.kind === "api_key"
          ? { fields: connector.auth.fields }
          : {}),
      };
      if (connector.auth.kind === "oauth_mcp") {
        const configured = this.upstreamUrl(connector) !== undefined;
        const connection = configured
          ? connections.get(connector.id)
          : undefined;
        return {
          ...base,
          status: !configured
            ? "unavailable"
            : connection
              ? connection.status === "active"
                ? "own"
                : "needs_reconnect"
              : "available",
          sharedBy: null,
          updatedAt: connection?.updatedAt.toISOString() ?? null,
        } satisfies ConnectorView;
      }
      const resolved = resolveRows(
        rows.filter((row) => row.connectorId === connector.id),
      );
      if (!resolved)
        return {
          ...base,
          status: "available",
          sharedBy: null,
          updatedAt: null,
        } satisfies ConnectorView;
      return {
        ...base,
        status: resolved.resolution.source === "own" ? "own" : "shared",
        sharedBy:
          resolved.resolution.source === "own"
            ? null
            : { displayName: resolved.row.ownerDisplayName },
        updatedAt:
          resolved.resolution.source === "own"
            ? resolved.row.updatedAt.toISOString()
            : null,
      } satisfies ConnectorView;
    });
  }

  /**
   * Sets or replaces the principal's own API key credential. For `anthropic` it also creates the Bifrost provider
   * key (first time) or replaces its value in place, and re-pins every affected virtual key before returning.
   * @throws HttpError 404 `unknown_connector`, 409 `wrong_auth_kind`, 400 `invalid_fields`, 502 `bifrost_unavailable`.
   */
  async put(
    principalId: string,
    connectorId: string,
    body: unknown,
  ): Promise<{ connector: string; status: "own"; updatedAt: string }> {
    const connector = requireConnector(connectorId);
    if (connector.auth.kind !== "api_key")
      throw new HttpError(
        409,
        "This connector is not set with an API key",
        {},
        "wrong_auth_kind",
      );
    const fields = validateFields(
      connector,
      (body as { fields?: unknown }).fields,
    );

    const saved = await this.deps.store.withPrincipalLock(
      principalId,
      async (tx) => {
        if (connector.id !== ANTHROPIC) {
          const { updatedAt } = await tx.saveApiKeyCredential(
            principalId,
            connector.id,
            fields,
            null,
          );
          return { updatedAt, affected: [] as string[] };
        }
        return this.saveAnthropic(tx, principalId, fields.apiKey as string);
      },
    );
    log("credential_set", { principalId, connector: connector.id });
    if (saved.affected.length > 0)
      await repinOrThrow(this.deps.virtualKeys, saved.affected);
    return {
      connector: connector.id,
      status: "own",
      updatedAt: saved.updatedAt.toISOString(),
    };
  }

  /**
   * Removes the principal's own credential (its grants go with it). For `anthropic`, the affected virtual keys are
   * re-pinned or deactivated first and only then is the provider key deleted from Bifrost, so no virtual key is
   * ever left pointing at a missing key. If that fails the credential is already gone: the provider key id is
   * logged, the gateway's next lookup deactivates the virtual keys, and the hourly provider key sweep
   * (providerKeys.ts) deletes the leftover key.
   * An OAuth connection is revoked upstream first (best effort) and then deleted.
   * @throws HttpError 404 `unknown_connector` or `no_credential`, 502 `bifrost_unavailable`.
   */
  async remove(principalId: string, connectorId: string): Promise<void> {
    const connector = requireConnector(connectorId);
    if (connector.auth.kind === "oauth_mcp")
      return this.deps.oauth.remove(principalId, connector.id);
    const removed =
      connector.auth.kind === "api_key"
        ? await this.deps.store.withPrincipalLock(principalId, async (tx) => {
            const existing = await tx.getApiKeyCredential(
              principalId,
              connector.id,
            );
            if (!existing) return undefined;
            const affected = await tx.affectedPrincipalIds(existing.id);
            await tx.deleteApiKeyCredential(principalId, connector.id);
            return { affected, providerKeyId: existing.bifrostProviderKeyId };
          })
        : undefined;
    if (!removed)
      throw new HttpError(404, "No credential to delete", {}, "no_credential");
    log("credential_deleted", { principalId, connector: connector.id });
    if (connector.id !== ANTHROPIC) return;

    try {
      await repinOrThrow(this.deps.virtualKeys, removed.affected);
      if (removed.providerKeyId)
        await this.deps.bifrost.deleteProviderKey(removed.providerKeyId);
    } catch (e) {
      log("provider_key_cleanup_incomplete", {
        principalId,
        providerKeyId: removed.providerKeyId,
      });
      throw e;
    }
  }

  /**
   * The credentials the MCP service may use for the principal: `target: "mcp"` connectors only (API keys and
   * OAuth connections), limited to `requested` when given. Connectors that don't resolve, and OAuth connections
   * that can't be refreshed, are left out. Logs one `resolve` event per connector (credential id and source,
   * never a value).
   */
  async resolve(
    principalId: string,
    requested?: readonly string[],
  ): Promise<{ resolved: Record<string, ResolvedCredential> }> {
    const wanted = CATALOG.filter(
      (c) =>
        c.target === "mcp" &&
        (requested === undefined || requested.includes(c.id)),
    );
    const resolved: Record<string, ResolvedCredential> = {
      ...(await this.resolveApiKeys(
        principalId,
        wanted.filter((c) => c.auth.kind === "api_key"),
      )),
    };
    for (const connector of wanted) {
      if (connector.auth.kind !== "oauth_mcp") continue;
      const upstreamUrl = this.deps.upstreamUrls[connector.auth.upstreamUrlEnv];
      if (!upstreamUrl) continue;
      const entry = await this.deps.oauth.resolve(
        principalId,
        { ...connector, auth: connector.auth },
        upstreamUrl,
      );
      if (!entry) continue;
      resolved[connector.id] = entry;
      log("resolve", {
        principalId,
        connector: connector.id,
        credentialId: entry.credentialId,
        source: "own",
      });
    }
    return { resolved };
  }

  /**
   * The MCP service reports that an OAuth upstream rejected the principal's token (docs/phase4-api.md §3.2): one
   * forced refresh decides whether the connection needs reconnecting.
   * @throws HttpError 404 `unknown_connector`, or `no_credential` for a connector that has no OAuth connection.
   */
  async needsReconnect(
    principalId: string,
    connectorId: string,
  ): Promise<{ status: ConnectionStatus }> {
    const connector = requireConnector(connectorId);
    if (connector.auth.kind !== "oauth_mcp")
      throw new HttpError(404, "No connection", {}, "no_credential");
    return {
      status: await this.deps.oauth.needsReconnect(principalId, connector.id),
    };
  }

  /** The configured upstream URL of an OAuth connector; undefined for any other or an unconfigured one. */
  private upstreamUrl(connector: Connector | undefined): string | undefined {
    return connector?.auth.kind === "oauth_mcp"
      ? this.deps.upstreamUrls[connector.auth.upstreamUrlEnv]
      : undefined;
  }

  private async resolveApiKeys(
    principalId: string,
    connectors: Connector[],
  ): Promise<Record<string, ResolvedApiKey>> {
    if (connectors.length === 0) return {};
    const rows = await this.deps.store.candidates(
      principalId,
      connectors.map((c) => c.id),
    );
    const winners = connectors.flatMap((connector) => {
      const resolved = resolveRows(
        rows.filter((row) => row.connectorId === connector.id),
      );
      return resolved ? [{ connector, ...resolved }] : [];
    });
    const fields = await this.deps.store.readFields(
      winners.map(({ connector, resolution }) => ({
        credentialId: resolution.credentialId,
        ownerId: resolution.ownerId,
        connectorId: connector.id,
      })),
    );
    const resolved: Record<string, ResolvedApiKey> = {};
    for (const { connector, resolution } of winners) {
      const values = fields.get(resolution.credentialId);
      if (!values) continue;
      resolved[connector.id] = {
        credentialId: resolution.credentialId,
        auth: "api_key",
        fields: values,
      };
      log("resolve", {
        principalId,
        connector: connector.id,
        credentialId: resolution.credentialId,
        source: resolution.source,
      });
    }
    return resolved;
  }

  private async saveAnthropic(
    tx: CredentialTx,
    principalId: string,
    apiKey: string,
  ): Promise<{ updatedAt: Date; affected: string[] }> {
    const ensured = await ensureAnthropicProviderKey(
      tx,
      this.deps.bifrost,
      this.deps.allowedModels,
      principalId,
      apiKey,
      "replace",
    );
    try {
      return {
        // "replace" always writes the row.
        updatedAt: ensured.updatedAt as Date,
        affected: await tx.affectedPrincipalIds(ensured.credentialId),
      };
    } catch (e) {
      // The transaction rolls the rows back; a key created in Bifrost for this attempt would be left behind.
      if (ensured.createdKeyId)
        await this.deps.bifrost
          .deleteProviderKey(ensured.createdKeyId)
          .catch(() => {});
      throw e;
    }
  }
}

/** What `ensureAnthropicProviderKey` leaves behind. */
export interface EnsuredProviderKey {
  credentialId: string;
  providerKeyId: string;
  /** Set only when this call created the provider key, so a caller that fails later can delete it again. */
  createdKeyId: string | undefined;
  /** When the credential row was written; undefined when `existing: "keep"` reused a key and wrote nothing. */
  updatedAt: Date | undefined;
}

/**
 * Stores the principal's `anthropic` credential and makes sure Bifrost holds its key, inside the caller's
 * transaction. The credential row is written first (it supplies the id the provider key is named after), then
 * the Bifrost key is created, then the row gets the key's id; a Bifrost failure here deletes any key this call
 * made, and the caller's rollback takes the rows.
 * @param existing What to do when the credential already has a provider key. `"replace"` stores the new value and
 *   updates the Bifrost key in place, so virtual keys pinned to it stay pinned (docs/phase4-notes.md, V1
 *   follow-up 2). `"keep"` (the seed's rerun) changes nothing and reports the existing key.
 */
export async function ensureAnthropicProviderKey(
  tx: Pick<CredentialTx, "getApiKeyCredential" | "saveApiKeyCredential">,
  bifrost: Pick<
    BifrostAdmin,
    "createProviderKey" | "updateProviderKey" | "deleteProviderKey"
  >,
  models: string[],
  principalId: string,
  apiKey: string,
  existing: "replace" | "keep",
): Promise<EnsuredProviderKey> {
  const current = await tx.getApiKeyCredential(principalId, ANTHROPIC);
  if (current?.bifrostProviderKeyId && existing === "keep")
    return {
      credentialId: current.id,
      providerKeyId: current.bifrostProviderKeyId,
      createdKeyId: undefined,
      updatedAt: undefined,
    };

  let createdKeyId: string | undefined;
  try {
    let saved = await tx.saveApiKeyCredential(
      principalId,
      ANTHROPIC,
      { apiKey },
      current?.bifrostProviderKeyId ?? null,
    );
    if (current?.bifrostProviderKeyId) {
      await bifrost.updateProviderKey({
        id: current.bifrostProviderKeyId,
        name: current.bifrostProviderKeyId,
        value: apiKey,
        models,
      });
      return {
        credentialId: saved.id,
        providerKeyId: current.bifrostProviderKeyId,
        createdKeyId,
        updatedAt: saved.updatedAt,
      };
    }
    const providerKeyId = `anthropic-${saved.id}`;
    await bifrost.createProviderKey({
      id: providerKeyId,
      name: providerKeyId,
      value: apiKey,
      models,
    });
    createdKeyId = providerKeyId;
    saved = await tx.saveApiKeyCredential(
      principalId,
      ANTHROPIC,
      { apiKey },
      providerKeyId,
    );
    return {
      credentialId: saved.id,
      providerKeyId,
      createdKeyId,
      updatedAt: saved.updatedAt,
    };
  } catch (e) {
    if (createdKeyId)
      await bifrost.deleteProviderKey(createdKeyId).catch(() => {});
    throw e;
  }
}

function requireConnector(id: string): Connector {
  const connector = getConnector(id);
  if (!connector)
    throw new HttpError(404, "Unknown connector", {}, "unknown_connector");
  return connector;
}

/** The winning row for one connector's candidates, by resolution order (docs/phase4-plan.md §3). */
function resolveRows(
  rows: readonly CredentialRow[],
): { resolution: Resolution; row: CredentialRow } | undefined {
  const own = rows.find((row) => row.grant === undefined);
  const grants = rows.filter((row) => row.grant !== undefined);
  const resolution = resolveCredential(
    own && candidate(own),
    grants.map((row): GrantCandidate => ({
      ...candidate(row),
      grantId: (row.grant as NonNullable<CredentialRow["grant"]>).id,
      granteeId: (row.grant as NonNullable<CredentialRow["grant"]>).granteeId,
      createdAt: (row.grant as NonNullable<CredentialRow["grant"]>).createdAt,
    })),
  );
  if (!resolution) return undefined;
  const row = rows.find((r) => r.credentialId === resolution.credentialId);
  return row && { resolution, row };
}

function candidate(row: CredentialRow): Candidate {
  return {
    credentialId: row.credentialId,
    ownerId: row.ownerId,
    bifrostProviderKeyId: row.bifrostProviderKeyId,
  };
}
