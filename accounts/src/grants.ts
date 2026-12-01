import { HttpError, log } from "@samu/server-kit";
import { getConnector, isShareable } from "./catalog.js";
import { cleanDisplayName } from "./userinfo.js";
import { ANTHROPIC } from "./virtualKeys.js";

export const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export interface PrincipalSummary {
  id: string;
  displayName: string | null;
}

/** A grant on one of the caller's own credentials, as stored; `grantee` null is everyone. */
export interface GrantRecord {
  id: string;
  connectorId: string;
  grantee: PrincipalSummary | null;
  createdAt: Date;
}

/** The writes of a grant change, inside one transaction holding the owner's lock. */
export interface GrantTx {
  getApiKeyCredential(
    principalId: string,
    connectorId: string,
  ): Promise<{ id: string } | undefined>;
  getPrincipal(principalId: string): Promise<PrincipalSummary | undefined>;
  /** Whether the credential already has a grant for this grantee (null: everyone). */
  grantExists(credentialId: string, granteeId: string | null): Promise<boolean>;
  insertGrant(
    credentialId: string,
    granteeId: string | null,
  ): Promise<{ id: string; createdAt: Date }>;
  /** The grant, only when it is on a credential the principal owns. */
  getOwnedGrant(
    ownerId: string,
    grantId: string,
  ): Promise<
    { id: string; credentialId: string; connectorId: string } | undefined
  >;
  deleteGrant(grantId: string): Promise<void>;
  /** The credential's owner, its explicit grantees, and every principal when a wildcard grant exists. */
  affectedPrincipalIds(credentialId: string): Promise<string[]>;
}

export interface GrantStore {
  /** Runs `fn` in a transaction holding `pg_advisory_xact_lock` on the principal (docs/phase4-api.md §4). */
  withPrincipalLock<T>(
    principalId: string,
    fn: (tx: GrantTx) => Promise<T>,
  ): Promise<T>;
  /** Grants on the owner's own credentials, oldest first. */
  listGrants(ownerId: string): Promise<GrantRecord[]>;
  /** Every principal except `excludeId`, oldest first. */
  listOtherPrincipals(excludeId: string): Promise<PrincipalSummary[]>;
}

/** One grant in the API's shape (docs/phase4-api.md §2). */
export interface GrantView {
  id: string;
  connector: string;
  grantee: PrincipalSummary | "everyone";
  createdAt: string;
}

export interface GrantServiceDeps {
  store: GrantStore;
  virtualKeys: { repin(principalIds: readonly string[]): Promise<void> };
}

/** Creating, listing and revoking grants on a person's own API-key credentials. */
export class GrantService {
  constructor(private readonly deps: GrantServiceDeps) {}

  async list(
    principalId: string,
  ): Promise<{ grants: GrantView[]; principals: PrincipalSummary[] }> {
    const [grants, principals] = await Promise.all([
      this.deps.store.listGrants(principalId),
      this.deps.store.listOtherPrincipals(principalId),
    ]);
    return {
      grants: grants.map(grantView),
      principals: principals.map(cleanSummary),
    };
  }

  /**
   * Grants the caller's own API key to one principal or, with `"everyone"`, to all. For `anthropic`, every affected
   * virtual key is re-pinned after the grant commits and before returning. If that fails the grant stays (as for a
   * credential write): the grantee's key is brought in line at their next lookup, and the caller sees a 502.
   * @throws HttpError 400 `invalid_body` or `invalid_grantee`, 404 `unknown_connector` or `no_credential`,
   *   409 `not_shareable` or `grant_exists`, 502 `bifrost_unavailable`.
   */
  async create(principalId: string, body: unknown): Promise<GrantView> {
    const { connector: connectorId, grantee } = body as {
      connector?: unknown;
      grantee?: unknown;
    };
    if (typeof connectorId !== "string" || typeof grantee !== "string")
      throw new HttpError(
        400,
        "connector and grantee must be strings",
        {},
        "invalid_body",
      );
    const connector = getConnector(connectorId);
    if (!connector)
      throw new HttpError(404, "Unknown connector", {}, "unknown_connector");
    if (!isShareable(connector))
      throw new HttpError(
        409,
        "This connector can't be shared",
        {},
        "not_shareable",
      );

    const created = await this.deps.store.withPrincipalLock(
      principalId,
      async (tx) => {
        const credential = await tx.getApiKeyCredential(
          principalId,
          connector.id,
        );
        if (!credential)
          throw new HttpError(
            404,
            "No credential to share",
            {},
            "no_credential",
          );
        const target = await resolveGrantee(tx, principalId, grantee);
        if (await tx.grantExists(credential.id, target?.id ?? null))
          throw new HttpError(409, "Already granted", {}, "grant_exists");
        const { id, createdAt } = await tx.insertGrant(
          credential.id,
          target?.id ?? null,
        );
        return {
          view: grantView({
            id,
            connectorId: connector.id,
            grantee: target,
            createdAt,
          }),
          affected: await tx.affectedPrincipalIds(credential.id),
        };
      },
    );
    log("grant_created", {
      principalId,
      connector: connector.id,
      grantId: created.view.id,
    });
    if (connector.id === ANTHROPIC) await this.repin(created.affected);
    return created.view;
  }

  /**
   * Revokes a grant the caller made. For `anthropic`, grantees' virtual keys are re-pinned or deactivated before
   * returning; as in `create`, a failure there leaves the revocation in place and answers 502.
   * @throws HttpError 404 `not_found` for a grant that doesn't exist or isn't the caller's, 502 `bifrost_unavailable`.
   */
  async revoke(principalId: string, grantId: string): Promise<void> {
    const revoked = await this.deps.store.withPrincipalLock(
      principalId,
      async (tx) => {
        const grant = await tx.getOwnedGrant(principalId, grantId);
        if (!grant) return undefined;
        // Taken before the delete, so a revoked grantee is among the principals to re-pin.
        const affected = await tx.affectedPrincipalIds(grant.credentialId);
        await tx.deleteGrant(grant.id);
        return { connectorId: grant.connectorId, affected };
      },
    );
    if (!revoked) throw new HttpError(404, "Not found");
    log("grant_revoked", {
      principalId,
      connector: revoked.connectorId,
      grantId,
    });
    if (revoked.connectorId === ANTHROPIC) await this.repin(revoked.affected);
  }

  private async repin(principalIds: readonly string[]): Promise<void> {
    try {
      await this.deps.virtualKeys.repin(principalIds);
    } catch {
      // repin logs each failing principal; the caller learns only that Bifrost didn't take the change.
      log("repin_incomplete", { count: principalIds.length });
      throw new HttpError(
        502,
        "Model gateway unavailable",
        {},
        "bifrost_unavailable",
      );
    }
  }
}

/** The grantee principal, or null for everyone. A malformed, unknown or own id is `invalid_grantee`. */
async function resolveGrantee(
  tx: GrantTx,
  ownerId: string,
  grantee: string,
): Promise<PrincipalSummary | null> {
  if (grantee === "everyone") return null;
  // Format first: a non-uuid reaching the database would be a query error (a 500), not a 400.
  const principal =
    UUID_PATTERN.test(grantee) && grantee !== ownerId
      ? await tx.getPrincipal(grantee)
      : undefined;
  if (!principal)
    throw new HttpError(400, "Unknown grantee", {}, "invalid_grantee");
  return principal;
}

/** Display names are cleaned on the way out as well as the way in (docs/phase4-api.md §2). */
function cleanSummary(principal: PrincipalSummary): PrincipalSummary {
  return {
    id: principal.id,
    displayName:
      principal.displayName === null
        ? null
        : cleanDisplayName(principal.displayName),
  };
}

function grantView(grant: GrantRecord): GrantView {
  return {
    id: grant.id,
    connector: grant.connectorId,
    grantee: grant.grantee ? cleanSummary(grant.grantee) : "everyone",
    createdAt: grant.createdAt.toISOString(),
  };
}
