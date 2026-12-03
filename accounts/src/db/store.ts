import {
  and,
  asc,
  eq,
  gt,
  inArray,
  isNotNull,
  isNull,
  lt,
  lte,
  ne,
  or,
  sql,
} from "drizzle-orm";
import type { InternalKey } from "@samu/server-kit";
import type { CleanupStore } from "../cleanup.js";
import type {
  ClaimedPending,
  ConnectStore,
  NewConnection,
  NewPending,
} from "../connect.js";
import type {
  CredentialRow,
  CredentialStore,
  CredentialTx,
} from "../credentials.js";
import { KeyRing } from "../crypto.js";
import type {
  GrantRecord,
  GrantStore,
  GrantTx,
  PrincipalSummary,
} from "../grants.js";
import type {
  ConnectionRecord,
  ConnectionStatus,
  ConnectionTx,
  OAuthConnectionStore,
} from "../oauthConnections.js";
import type { TokenSet } from "../oauth.js";
import type { Principal, PrincipalStore } from "../principals.js";
import type { ProviderKeyStore } from "../providerKeys.js";
import type { EncryptedTable, ReencryptStore } from "../reencrypt.js";
import {
  resolveCredential,
  type GrantCandidate,
  type Resolution,
} from "../resolution.js";
import type { SeedStore, SeedTx } from "../seed.js";
import type { SigningKeyStore } from "../signingKeys.js";
import type { ProfileStore } from "../userinfo.js";
import type { StoredVirtualKey } from "../virtualKeys.js";
import type { Database } from "./index.js";
import {
  apiKeyCredentials,
  grants,
  oauthConnections,
  oauthPending,
  principals,
  signingKeys,
  virtualKeys,
} from "./schema.js";

type Tx = Parameters<Parameters<Database["transaction"]>[0]>[0];

const utcNow = sql`(now() AT TIME ZONE 'UTC')`;

/**
 * Takes the transaction-scoped advisory lock of a principal's connection for a connector (docs/phase4-api.md §8).
 * Refresh, delete and reconnect all take it, keyed by the pair because a first connection has no row yet.
 * hashtextextended maps the key to the 64-bit integer the lock needs.
 */
async function lockConnection(
  trx: Tx,
  principalId: string,
  connectorId: string,
): Promise<void> {
  await trx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtextextended(${`oauth-connection:${principalId}:${connectorId}`}, 0))`,
  );
}

/** The Drizzle implementation of the stores the services are written against. Encrypts and decrypts at this edge. */
export class DrizzleStore
  implements
    PrincipalStore,
    ProfileStore,
    SeedStore,
    CredentialStore,
    GrantStore,
    SigningKeyStore,
    CleanupStore,
    ReencryptStore,
    ProviderKeyStore,
    ConnectStore,
    OAuthConnectionStore
{
  constructor(
    private readonly db: Database,
    private readonly keys: KeyRing,
  ) {}

  async upsertBySubject(subject: string): Promise<Principal> {
    const [row] = await this.db
      .insert(principals)
      .values({ subject })
      .onConflictDoUpdate({
        target: principals.subject,
        set: { lastSeenAt: utcNow },
      })
      .returning();
    return row as Principal;
  }

  async findBySubject(subject: string): Promise<Principal | undefined> {
    const [row] = await this.db
      .select()
      .from(principals)
      .where(eq(principals.subject, subject));
    return row;
  }

  async recordProfileCheck(
    principalId: string,
    name: string | null,
    checkedAt: Date,
  ): Promise<void> {
    await this.db
      .update(principals)
      .set({
        profileCheckedAt: checkedAt,
        // Only a non-empty name replaces the stored one, so a name set with the CLI survives a nameless userinfo.
        ...(name === null ? {} : { displayName: name }),
      })
      .where(eq(principals.id, principalId));
  }

  async setDisplayName(principalId: string, name: string): Promise<boolean> {
    const rows = await this.db
      .update(principals)
      .set({ displayName: name })
      .where(eq(principals.id, principalId))
      .returning({ id: principals.id });
    return rows.length > 0;
  }

  /** Every principal, oldest first. */
  async listPrincipals(): Promise<Principal[]> {
    return this.db.select().from(principals).orderBy(asc(principals.createdAt));
  }

  async listOtherPrincipals(excludeId: string): Promise<PrincipalSummary[]> {
    return this.db
      .select({ id: principals.id, displayName: principals.displayName })
      .from(principals)
      .where(ne(principals.id, excludeId))
      .orderBy(asc(principals.createdAt), asc(principals.id));
  }

  async listGrants(ownerId: string): Promise<GrantRecord[]> {
    const rows = await this.db
      .select({
        id: grants.id,
        connectorId: apiKeyCredentials.connectorId,
        granteeId: grants.granteeId,
        granteeDisplayName: principals.displayName,
        createdAt: grants.createdAt,
      })
      .from(grants)
      .innerJoin(
        apiKeyCredentials,
        eq(grants.credentialId, apiKeyCredentials.id),
      )
      .leftJoin(principals, eq(principals.id, grants.granteeId))
      .where(eq(apiKeyCredentials.ownerId, ownerId))
      .orderBy(asc(grants.createdAt), asc(grants.id));
    return rows.map((row) => ({
      id: row.id,
      connectorId: row.connectorId,
      grantee: row.granteeId
        ? { id: row.granteeId, displayName: row.granteeDisplayName }
        : null,
      createdAt: row.createdAt,
    }));
  }

  async candidates(
    principalId: string,
    connectorIds?: readonly string[],
  ): Promise<CredentialRow[]> {
    const connectorFilter = connectorIds
      ? inArray(apiKeyCredentials.connectorId, [...connectorIds])
      : undefined;
    const columns = {
      connectorId: apiKeyCredentials.connectorId,
      credentialId: apiKeyCredentials.id,
      ownerId: apiKeyCredentials.ownerId,
      ownerDisplayName: principals.displayName,
      bifrostProviderKeyId: apiKeyCredentials.bifrostProviderKeyId,
      updatedAt: apiKeyCredentials.updatedAt,
    };
    const own: CredentialRow[] = await this.db
      .select(columns)
      .from(apiKeyCredentials)
      .innerJoin(principals, eq(principals.id, apiKeyCredentials.ownerId))
      .where(and(eq(apiKeyCredentials.ownerId, principalId), connectorFilter));
    const granted = await this.db
      .select({
        ...columns,
        grantId: grants.id,
        granteeId: grants.granteeId,
        grantedAt: grants.createdAt,
      })
      .from(grants)
      .innerJoin(
        apiKeyCredentials,
        eq(grants.credentialId, apiKeyCredentials.id),
      )
      .innerJoin(principals, eq(principals.id, apiKeyCredentials.ownerId))
      .where(
        and(
          or(eq(grants.granteeId, principalId), isNull(grants.granteeId)),
          connectorFilter,
        ),
      );
    return [
      ...own,
      ...granted.map(({ grantId, granteeId, grantedAt, ...row }) => ({
        ...row,
        grant: { id: grantId, granteeId, createdAt: grantedAt },
      })),
    ];
  }

  async readFields(
    credentials: ReadonlyArray<{
      credentialId: string;
      ownerId: string;
      connectorId: string;
    }>,
  ): Promise<Map<string, Record<string, string>>> {
    const fields = new Map<string, Record<string, string>>();
    if (credentials.length === 0) return fields;
    const rows = await this.db
      .select()
      .from(apiKeyCredentials)
      .where(
        inArray(
          apiKeyCredentials.id,
          credentials.map((c) => c.credentialId),
        ),
      );
    for (const row of rows) {
      const plaintext = this.keys.decrypt(
        {
          ciphertext: row.ciphertext,
          nonce: row.nonce,
          keyVersion: row.keyVersion,
        },
        {
          table: "ApiKeyCredentials",
          principalId: row.ownerId,
          connectorId: row.connectorId,
        },
      );
      fields.set(
        row.id,
        JSON.parse(plaintext.toString("utf8")) as Record<string, string>,
      );
    }
    return fields;
  }

  async knownProviderKeyIds(): Promise<Set<string>> {
    const rows = await this.db
      .select({ id: apiKeyCredentials.bifrostProviderKeyId })
      .from(apiKeyCredentials)
      .where(isNotNull(apiKeyCredentials.bifrostProviderKeyId));
    return new Set(rows.flatMap((row) => (row.id ? [row.id] : [])));
  }

  async principalsPinnedTo(providerKeyId: string): Promise<string[]> {
    const rows = await this.db
      .select({ id: virtualKeys.principalId })
      .from(virtualKeys)
      .where(eq(virtualKeys.pinnedProviderKeyId, providerKeyId));
    return rows.map((row) => row.id);
  }

  async insertSigningKey(key: InternalKey): Promise<void> {
    await this.db.insert(signingKeys).values({
      kid: key.kid,
      publicJwk: key.jwk as Record<string, string>,
      notBefore: key.notBefore,
      expiresAt: key.expiresAt,
    });
  }

  async listSigningKeys(at: Date): Promise<InternalKey[]> {
    const rows = await this.db
      .select()
      .from(signingKeys)
      .where(
        and(lte(signingKeys.notBefore, at), gt(signingKeys.expiresAt, at)),
      );
    return rows.map((row) => ({
      kid: row.kid,
      jwk: row.publicJwk,
      notBefore: row.notBefore,
      expiresAt: row.expiresAt,
    }));
  }

  async deleteExpiredSigningKeys(now: Date): Promise<number> {
    const rows = await this.db
      .delete(signingKeys)
      .where(lt(signingKeys.expiresAt, now))
      .returning({ kid: signingKeys.kid });
    return rows.length;
  }

  async deleteSpentOAuthPending(now: Date): Promise<number> {
    const rows = await this.db
      .delete(oauthPending)
      .where(
        or(lt(oauthPending.expiresAt, now), isNotNull(oauthPending.usedAt)),
      )
      .returning({ hash: oauthPending.stateHash });
    return rows.length;
  }

  async reencryptBatch(table: EncryptedTable, limit: number): Promise<number> {
    const current = this.keys.currentVersion;
    return this.db.transaction(async (trx) => {
      if (table === "ApiKeyCredentials") {
        const rows = await trx
          .select()
          .from(apiKeyCredentials)
          .where(lt(apiKeyCredentials.keyVersion, current))
          .limit(limit)
          .for("update");
        for (const row of rows) {
          const sealed = this.keys.reencrypt(row, {
            table,
            principalId: row.ownerId,
            connectorId: row.connectorId,
          });
          await trx
            .update(apiKeyCredentials)
            .set(sealed)
            .where(eq(apiKeyCredentials.id, row.id));
        }
        return rows.length;
      }
      if (table === "OAuthConnections") {
        const rows = await trx
          .select()
          .from(oauthConnections)
          .where(lt(oauthConnections.keyVersion, current))
          .limit(limit)
          .for("update");
        for (const row of rows) {
          const sealed = this.keys.reencrypt(row, {
            table,
            principalId: row.ownerId,
            connectorId: row.connectorId,
          });
          await trx
            .update(oauthConnections)
            .set(sealed)
            .where(eq(oauthConnections.id, row.id));
        }
        return rows.length;
      }
      const rows = await trx
        .select()
        .from(virtualKeys)
        .where(lt(virtualKeys.keyVersion, current))
        .limit(limit)
        .for("update");
      for (const row of rows) {
        const sealed = this.keys.reencrypt(row, {
          table,
          principalId: row.principalId,
        });
        await trx
          .update(virtualKeys)
          .set(sealed)
          .where(eq(virtualKeys.principalId, row.principalId));
      }
      return rows.length;
    });
  }

  async deleteStalePendingFlows(): Promise<number> {
    const rows = await this.db
      .delete(oauthPending)
      .where(lt(oauthPending.keyVersion, this.keys.currentVersion))
      .returning({ hash: oauthPending.stateHash });
    return rows.length;
  }

  async insertPending(pending: NewPending): Promise<void> {
    const sealed = this.keys.encrypt(Buffer.from(pending.verifier, "utf8"), {
      table: "OAuthPending",
      principalId: pending.principalId,
      connectorId: pending.connectorId,
    });
    await this.db.insert(oauthPending).values({
      stateHash: pending.stateHash,
      principalId: pending.principalId,
      connectorId: pending.connectorId,
      verifierCiphertext: sealed.ciphertext,
      nonce: sealed.nonce,
      keyVersion: sealed.keyVersion,
      issuer: pending.issuer,
      issRequired: pending.issRequired,
      tokenEndpoint: pending.tokenEndpoint,
      resource: pending.resource,
      revocationEndpoint: pending.revocationEndpoint,
      expiresAt: pending.expiresAt,
    });
  }

  async claimPending(
    stateHash: Buffer,
    now: Date,
  ): Promise<ClaimedPending | undefined> {
    // One statement: of two finishes racing on a state, only one gets a row back.
    const [row] = await this.db
      .update(oauthPending)
      .set({ usedAt: utcNow })
      .where(
        and(
          eq(oauthPending.stateHash, stateHash),
          isNull(oauthPending.usedAt),
          gt(oauthPending.expiresAt, now),
        ),
      )
      .returning();
    if (!row) return undefined;
    const verifier = this.keys
      .decrypt(
        {
          ciphertext: row.verifierCiphertext,
          nonce: row.nonce,
          keyVersion: row.keyVersion,
        },
        {
          table: "OAuthPending",
          principalId: row.principalId,
          connectorId: row.connectorId,
        },
      )
      .toString("utf8");
    return {
      principalId: row.principalId,
      connectorId: row.connectorId,
      verifier,
      issuer: row.issuer,
      issRequired: row.issRequired,
      tokenEndpoint: row.tokenEndpoint,
      resource: row.resource,
      revocationEndpoint: row.revocationEndpoint,
    };
  }

  async saveConnection(connection: NewConnection) {
    return this.db.transaction(async (trx) => {
      // The refresh's lock, so a refresh in flight can't overwrite this connection or mark it needs_reconnect.
      await lockConnection(trx, connection.principalId, connection.connectorId);
      const [existing] = await trx
        .select()
        .from(oauthConnections)
        .where(
          and(
            eq(oauthConnections.ownerId, connection.principalId),
            eq(oauthConnections.connectorId, connection.connectorId),
          ),
        )
        .for("update");
      const replaced = existing && {
        issuer: existing.issuer,
        revocationEndpoint: existing.revocationEndpoint,
        ...this.openTokens(existing),
      };
      const sealed = this.sealTokens(
        connection.principalId,
        connection.connectorId,
        connection.tokens,
      );
      const values = {
        ...sealed,
        issuer: connection.issuer,
        tokenEndpoint: connection.tokenEndpoint,
        resource: connection.resource,
        clientId: connection.clientId,
        revocationEndpoint: connection.revocationEndpoint,
        accessTokenExpiresAt: connection.tokens.expiresAt,
        status: "active" satisfies ConnectionStatus,
      };
      await trx
        .insert(oauthConnections)
        .values({
          ownerId: connection.principalId,
          connectorId: connection.connectorId,
          ...values,
        })
        .onConflictDoUpdate({
          target: [oauthConnections.ownerId, oauthConnections.connectorId],
          set: { ...values, updatedAt: utcNow },
        });
      return replaced;
    });
  }

  async getConnection(
    principalId: string,
    connectorId: string,
  ): Promise<ConnectionRecord | undefined> {
    const [row] = await this.db
      .select()
      .from(oauthConnections)
      .where(
        and(
          eq(oauthConnections.ownerId, principalId),
          eq(oauthConnections.connectorId, connectorId),
        ),
      );
    return row && this.toRecord(row);
  }

  async listConnections(principalId: string) {
    const rows = await this.db
      .select({
        connectorId: oauthConnections.connectorId,
        status: oauthConnections.status,
        resource: oauthConnections.resource,
        updatedAt: oauthConnections.updatedAt,
      })
      .from(oauthConnections)
      .where(eq(oauthConnections.ownerId, principalId));
    return rows.map((row) => ({
      ...row,
      status: row.status as ConnectionStatus,
    }));
  }

  async withConnectionLock<T>(
    principalId: string,
    connectorId: string,
    fn: (tx: ConnectionTx) => Promise<T>,
  ): Promise<T> {
    return this.db.transaction(async (trx) => {
      await lockConnection(trx, principalId, connectorId);
      const mine = and(
        eq(oauthConnections.ownerId, principalId),
        eq(oauthConnections.connectorId, connectorId),
      );
      const read = async () => {
        const [row] = await trx.select().from(oauthConnections).where(mine);
        return row;
      };
      return fn({
        get: async () => {
          const row = await read();
          return row && this.toRecord(row);
        },
        saveTokens: async (tokens: TokenSet) => {
          const row = await read();
          if (!row) return;
          const previous = this.openTokens(row);
          const sealed = this.sealTokens(row.ownerId, row.connectorId, {
            ...tokens,
            // A server that doesn't rotate refresh tokens leaves the old one valid.
            refreshToken: tokens.refreshToken ?? previous.refreshToken,
            scope: tokens.scope ?? previous.scope,
          });
          await trx
            .update(oauthConnections)
            .set({ ...sealed, accessTokenExpiresAt: tokens.expiresAt })
            .where(mine);
        },
        markNeedsReconnect: async () => {
          await trx
            .update(oauthConnections)
            .set({
              status: "needs_reconnect" satisfies ConnectionStatus,
              updatedAt: utcNow,
            })
            .where(mine);
        },
        delete: async () => {
          await trx.delete(oauthConnections).where(mine);
        },
      });
    });
  }

  /** Encrypts the token JSON of a connection row, bound to its owner and connector. */
  private sealTokens(
    principalId: string,
    connectorId: string,
    tokens: Pick<TokenSet, "accessToken" | "refreshToken" | "scope">,
  ) {
    const sealed = this.keys.encrypt(
      Buffer.from(
        JSON.stringify({
          accessToken: tokens.accessToken,
          refreshToken: tokens.refreshToken,
          scope: tokens.scope,
        }),
      ),
      { table: "OAuthConnections", principalId, connectorId },
    );
    return {
      ciphertext: sealed.ciphertext,
      nonce: sealed.nonce,
      keyVersion: sealed.keyVersion,
    };
  }

  private openTokens(row: typeof oauthConnections.$inferSelect): {
    accessToken: string;
    refreshToken: string | undefined;
    scope: string | undefined;
  } {
    return JSON.parse(
      this.keys
        .decrypt(row, {
          table: "OAuthConnections",
          principalId: row.ownerId,
          connectorId: row.connectorId,
        })
        .toString("utf8"),
    ) as {
      accessToken: string;
      refreshToken: string | undefined;
      scope: string | undefined;
    };
  }

  private toRecord(
    row: typeof oauthConnections.$inferSelect,
  ): ConnectionRecord {
    return {
      id: row.id,
      ownerId: row.ownerId,
      connectorId: row.connectorId,
      status: row.status as ConnectionStatus,
      ...this.openTokens(row),
      issuer: row.issuer,
      tokenEndpoint: row.tokenEndpoint,
      resource: row.resource,
      clientId: row.clientId,
      revocationEndpoint: row.revocationEndpoint,
      accessTokenExpiresAt: row.accessTokenExpiresAt,
      updatedAt: row.updatedAt,
    };
  }

  async withPrincipalLock<T>(
    principalId: string,
    fn: (tx: SeedTx & GrantTx) => Promise<T>,
  ): Promise<T> {
    return this.db.transaction(async (trx) => {
      // hashtextextended maps the id to the bigint key the advisory lock needs; held until the transaction ends.
      await trx.execute(
        sql`SELECT pg_advisory_xact_lock(hashtextextended(${principalId}, 0))`,
      );
      return fn(new DrizzleTx(trx, this.keys));
    });
  }
}

class DrizzleTx implements SeedTx, CredentialTx, GrantTx {
  constructor(
    private readonly trx: Tx,
    private readonly keys: KeyRing,
  ) {}

  async resolveCredential(
    principalId: string,
    connectorId: string,
  ): Promise<Resolution | undefined> {
    const [own] = await this.trx
      .select({
        credentialId: apiKeyCredentials.id,
        ownerId: apiKeyCredentials.ownerId,
        bifrostProviderKeyId: apiKeyCredentials.bifrostProviderKeyId,
      })
      .from(apiKeyCredentials)
      .where(
        and(
          eq(apiKeyCredentials.ownerId, principalId),
          eq(apiKeyCredentials.connectorId, connectorId),
        ),
      );
    const candidates: GrantCandidate[] = await this.trx
      .select({
        grantId: grants.id,
        granteeId: grants.granteeId,
        createdAt: grants.createdAt,
        credentialId: apiKeyCredentials.id,
        ownerId: apiKeyCredentials.ownerId,
        bifrostProviderKeyId: apiKeyCredentials.bifrostProviderKeyId,
      })
      .from(grants)
      .innerJoin(
        apiKeyCredentials,
        eq(grants.credentialId, apiKeyCredentials.id),
      )
      .where(
        and(
          eq(apiKeyCredentials.connectorId, connectorId),
          or(eq(grants.granteeId, principalId), isNull(grants.granteeId)),
        ),
      );
    return resolveCredential(own, candidates);
  }

  async getVirtualKey(
    principalId: string,
  ): Promise<StoredVirtualKey | undefined> {
    const [row] = await this.trx
      .select()
      .from(virtualKeys)
      .where(eq(virtualKeys.principalId, principalId));
    if (!row) return undefined;
    const value = this.keys
      .decrypt(
        {
          ciphertext: row.ciphertext,
          nonce: row.nonce,
          keyVersion: row.keyVersion,
        },
        { table: "VirtualKeys", principalId },
      )
      .toString("utf8");
    return {
      bifrostVirtualKeyId: row.bifrostVirtualKeyId,
      value,
      pinnedProviderKeyId: row.pinnedProviderKeyId,
    };
  }

  async saveVirtualKey(
    principalId: string,
    key: StoredVirtualKey,
  ): Promise<void> {
    const sealed = this.keys.encrypt(Buffer.from(key.value, "utf8"), {
      table: "VirtualKeys",
      principalId,
    });
    const values = {
      bifrostVirtualKeyId: key.bifrostVirtualKeyId,
      ciphertext: sealed.ciphertext,
      nonce: sealed.nonce,
      keyVersion: sealed.keyVersion,
      pinnedProviderKeyId: key.pinnedProviderKeyId,
    };
    await this.trx
      .insert(virtualKeys)
      .values({ principalId, ...values })
      .onConflictDoUpdate({
        target: virtualKeys.principalId,
        set: { ...values, updatedAt: utcNow },
      });
  }

  async setPinned(
    principalId: string,
    pinnedProviderKeyId: string | null,
  ): Promise<void> {
    await this.trx
      .update(virtualKeys)
      .set({ pinnedProviderKeyId, updatedAt: utcNow })
      .where(eq(virtualKeys.principalId, principalId));
  }

  async getApiKeyCredential(
    principalId: string,
    connectorId: string,
  ): Promise<{ id: string; bifrostProviderKeyId: string | null } | undefined> {
    const [row] = await this.trx
      .select({
        id: apiKeyCredentials.id,
        bifrostProviderKeyId: apiKeyCredentials.bifrostProviderKeyId,
      })
      .from(apiKeyCredentials)
      .where(
        and(
          eq(apiKeyCredentials.ownerId, principalId),
          eq(apiKeyCredentials.connectorId, connectorId),
        ),
      );
    return row;
  }

  async saveApiKeyCredential(
    principalId: string,
    connectorId: string,
    fields: Record<string, string>,
    bifrostProviderKeyId: string | null,
  ): Promise<{ id: string; updatedAt: Date }> {
    const sealed = this.keys.encrypt(Buffer.from(JSON.stringify(fields)), {
      table: "ApiKeyCredentials",
      principalId,
      connectorId,
    });
    const values = {
      ciphertext: sealed.ciphertext,
      nonce: sealed.nonce,
      keyVersion: sealed.keyVersion,
      bifrostProviderKeyId,
    };
    const [row] = await this.trx
      .insert(apiKeyCredentials)
      .values({ ownerId: principalId, connectorId, ...values })
      .onConflictDoUpdate({
        target: [apiKeyCredentials.ownerId, apiKeyCredentials.connectorId],
        set: { ...values, updatedAt: utcNow },
      })
      .returning({
        id: apiKeyCredentials.id,
        updatedAt: apiKeyCredentials.updatedAt,
      });
    return row as { id: string; updatedAt: Date };
  }

  async deleteApiKeyCredential(
    principalId: string,
    connectorId: string,
  ): Promise<void> {
    await this.trx
      .delete(apiKeyCredentials)
      .where(
        and(
          eq(apiKeyCredentials.ownerId, principalId),
          eq(apiKeyCredentials.connectorId, connectorId),
        ),
      );
  }

  async getPrincipal(
    principalId: string,
  ): Promise<PrincipalSummary | undefined> {
    const [row] = await this.trx
      .select({ id: principals.id, displayName: principals.displayName })
      .from(principals)
      .where(eq(principals.id, principalId));
    return row;
  }

  async grantExists(
    credentialId: string,
    granteeId: string | null,
  ): Promise<boolean> {
    const rows = await this.trx
      .select({ id: grants.id })
      .from(grants)
      .where(
        and(
          eq(grants.credentialId, credentialId),
          granteeId === null
            ? isNull(grants.granteeId)
            : eq(grants.granteeId, granteeId),
        ),
      );
    return rows.length > 0;
  }

  async insertGrant(
    credentialId: string,
    granteeId: string | null,
  ): Promise<{ id: string; createdAt: Date }> {
    const [row] = await this.trx
      .insert(grants)
      .values({ credentialId, granteeId })
      .returning({ id: grants.id, createdAt: grants.createdAt });
    return row as { id: string; createdAt: Date };
  }

  async getOwnedGrant(
    ownerId: string,
    grantId: string,
  ): Promise<
    { id: string; credentialId: string; connectorId: string } | undefined
  > {
    const [row] = await this.trx
      .select({
        id: grants.id,
        credentialId: grants.credentialId,
        connectorId: apiKeyCredentials.connectorId,
      })
      .from(grants)
      .innerJoin(
        apiKeyCredentials,
        eq(grants.credentialId, apiKeyCredentials.id),
      )
      .where(
        and(eq(grants.id, grantId), eq(apiKeyCredentials.ownerId, ownerId)),
      );
    return row;
  }

  async deleteGrant(grantId: string): Promise<void> {
    await this.trx.delete(grants).where(eq(grants.id, grantId));
  }

  async affectedPrincipalIds(credentialId: string): Promise<string[]> {
    const [credential] = await this.trx
      .select({ ownerId: apiKeyCredentials.ownerId })
      .from(apiKeyCredentials)
      .where(eq(apiKeyCredentials.id, credentialId));
    if (!credential) return [];
    const granted = await this.trx
      .select({ granteeId: grants.granteeId })
      .from(grants)
      .where(eq(grants.credentialId, credentialId));
    if (granted.some((grant) => grant.granteeId === null))
      return (
        await this.trx.select({ id: principals.id }).from(principals)
      ).map((row) => row.id);
    return [
      ...new Set([
        credential.ownerId,
        ...granted.flatMap((grant) =>
          grant.granteeId === null ? [] : [grant.granteeId],
        ),
      ]),
    ];
  }
}
