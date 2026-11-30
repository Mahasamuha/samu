import { and, asc, eq, isNull, or, sql } from "drizzle-orm";
import { KeyRing } from "../crypto.js";
import type { Principal, PrincipalStore } from "../principals.js";
import {
  resolveCredential,
  type GrantCandidate,
  type Resolution,
} from "../resolution.js";
import type { SeedStore, SeedTx } from "../seed.js";
import type { ProfileStore } from "../userinfo.js";
import type { StoredVirtualKey } from "../virtualKeys.js";
import type { Database } from "./index.js";
import {
  apiKeyCredentials,
  grants,
  principals,
  virtualKeys,
} from "./schema.js";

type Tx = Parameters<Parameters<Database["transaction"]>[0]>[0];

const utcNow = sql`(now() AT TIME ZONE 'UTC')`;

/** The Drizzle implementation of the stores the services are written against. Encrypts and decrypts at this edge. */
export class DrizzleStore implements PrincipalStore, ProfileStore, SeedStore {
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

  async withPrincipalLock<T>(
    principalId: string,
    fn: (tx: SeedTx) => Promise<T>,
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

class DrizzleTx implements SeedTx {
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

  async upsertApiKeyCredential(
    principalId: string,
    connectorId: string,
    fields: Record<string, string>,
    bifrostProviderKeyId: string | null,
  ): Promise<string> {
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
      .returning({ id: apiKeyCredentials.id });
    return (row as { id: string }).id;
  }
}
