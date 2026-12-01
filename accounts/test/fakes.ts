// Fakes shared by the service tests: a Bifrost admin recording what it was asked, and an in-memory credential
// store with the semantics of the real one (unique per owner and connector, grants cascade, failed transactions
// leave nothing behind).
import type {
  BifrostAdmin,
  CreateProviderKey,
  CreateVirtualKey,
  UpdateVirtualKey,
} from "../src/bifrost.js";
import type {
  CredentialRow,
  CredentialStore,
  CredentialTx,
} from "../src/credentials.js";
import type { PrincipalSummary } from "../src/grants.js";

/** A Bifrost admin that records every write and fails the ones a test switches off. */
export class FakeBifrost implements BifrostAdmin {
  /** Provider key writes in order (`create <id>`, `update <id>`, `delete <id>`); pass an array to interleave other events. */
  constructor(readonly events: string[] = []) {}

  /** Provider key writes made, by kind. */
  providerKeys: CreateProviderKey[] = [];
  updatedProviderKeys: CreateProviderKey[] = [];
  failures = { create: false, update: false, delete: false };

  /** Virtual keys created and updated. */
  created: CreateVirtualKey[] = [];
  updates: Array<{ id: string; update: UpdateVirtualKey }> = [];
  failUpdates = false;
  /** Virtual keys that already exist in Bifrost, by id (value: name). */
  existing = new Map<string, string>();
  deleted: string[] = [];

  createProviderKey(key: CreateProviderKey) {
    this.events.push(`create ${key.id}`);
    if (this.failures.create) return Promise.reject(new Error("bifrost"));
    this.providerKeys.push(key);
    return Promise.resolve();
  }
  updateProviderKey(key: CreateProviderKey) {
    this.events.push(`update ${key.id}`);
    if (this.failures.update) return Promise.reject(new Error("bifrost"));
    this.updatedProviderKeys.push(key);
    return Promise.resolve();
  }
  deleteProviderKey(id: string) {
    this.events.push(`delete ${id}`);
    if (this.failures.delete) return Promise.reject(new Error("bifrost"));
    return Promise.resolve();
  }
  listProviderKeyIds = () => Promise.resolve([] as string[]);
  getVirtualKey = () => Promise.reject(new Error("unused"));
  findVirtualKeysByName(name: string) {
    return Promise.resolve(
      [...this.existing]
        .filter(([, n]) => n === name)
        .map(([id]) => ({ id, name })),
    );
  }
  deleteVirtualKey(id: string) {
    this.deleted.push(id);
    this.existing.delete(id);
    return Promise.resolve();
  }
  createVirtualKey(key: CreateVirtualKey) {
    this.created.push(key);
    return Promise.resolve({ id: "bf-vk-1", value: "sk-bf-generated" });
  }
  updateVirtualKey(id: string, update: UpdateVirtualKey) {
    if (this.failUpdates) return Promise.reject(new Error("bifrost down"));
    this.updates.push({ id, update });
    return Promise.resolve();
  }
}

export interface StoredCredential {
  id: string;
  ownerId: string;
  connectorId: string;
  fields: Record<string, string>;
  providerKeyId: string | null;
  updatedAt: Date;
}

export interface StoredGrant {
  id: string;
  credentialId: string;
  granteeId: string | null;
  createdAt: Date;
}

/** In-memory credential store. Extended by tests that need grants and virtual keys on the same data. */
export class FakeCredentialStore implements CredentialStore, CredentialTx {
  credentials: StoredCredential[] = [];
  grants: StoredGrant[] = [];
  failSave = false;
  /** The principals whose lock was taken, in order. */
  locks: string[] = [];
  private seq = 0;
  private clock = 0;

  constructor(public principals: PrincipalSummary[]) {}

  /** Adds a credential as a write would; `providerKeyId` defaults to `pk-<id>` for `anthropic`. */
  addCredential(
    ownerId: string,
    connectorId: string,
    fields: Record<string, string> = { apiKey: "stored-value" },
  ): string {
    const id = `cred-${++this.seq}`;
    this.credentials.push({
      id,
      ownerId,
      connectorId,
      fields,
      providerKeyId: connectorId === "anthropic" ? `pk-${id}` : null,
      updatedAt: new Date("2026-12-01T10:00:00Z"),
    });
    return id;
  }

  /** Adds a grant directly; `createdAt` defaults to a time that increases with each call. */
  addGrant(
    credentialId: string,
    granteeId: string | null,
    createdAt = new Date(Date.UTC(2026, 10, 1, 0, 0, ++this.clock)),
  ): string {
    const id = `grant-${this.grants.length + 1}`;
    this.grants.push({ id, credentialId, granteeId, createdAt });
    return id;
  }

  withPrincipalLock<T>(
    principalId: string,
    fn: (tx: this) => Promise<T>,
  ): Promise<T> {
    this.locks.push(principalId);
    // A failed transaction leaves nothing behind.
    const snapshot = {
      credentials: this.credentials.map((c) => ({ ...c })),
      grants: [...this.grants],
    };
    return fn(this).catch((e: unknown) => {
      this.credentials = snapshot.credentials;
      this.grants = snapshot.grants;
      throw e;
    });
  }

  getApiKeyCredential(principalId: string, connectorId: string) {
    const c = this.credentials.find(
      (c) => c.ownerId === principalId && c.connectorId === connectorId,
    );
    return Promise.resolve(
      c && { id: c.id, bifrostProviderKeyId: c.providerKeyId },
    );
  }
  saveApiKeyCredential(
    principalId: string,
    connectorId: string,
    fields: Record<string, string>,
    providerKeyId: string | null,
  ) {
    if (this.failSave) return Promise.reject(new Error("db down"));
    let c = this.credentials.find(
      (c) => c.ownerId === principalId && c.connectorId === connectorId,
    );
    if (!c) {
      const id = this.addCredential(principalId, connectorId, fields);
      c = this.credentials.find((c) => c.id === id) as StoredCredential;
    }
    c.fields = fields;
    c.providerKeyId = providerKeyId;
    c.updatedAt = new Date("2026-12-01T11:00:00Z");
    return Promise.resolve({ id: c.id, updatedAt: c.updatedAt });
  }
  deleteApiKeyCredential(principalId: string, connectorId: string) {
    const gone = this.credentials.find(
      (c) => c.ownerId === principalId && c.connectorId === connectorId,
    );
    this.credentials = this.credentials.filter((c) => c !== gone);
    // The schema cascades grants with their credential.
    this.grants = this.grants.filter((g) => g.credentialId !== gone?.id);
    return Promise.resolve();
  }
  affectedPrincipalIds(credentialId: string) {
    const credential = this.credentials.find((c) => c.id === credentialId);
    if (!credential) return Promise.resolve([]);
    const granted = this.grants.filter((g) => g.credentialId === credentialId);
    if (granted.some((g) => g.granteeId === null))
      return Promise.resolve(this.principals.map((p) => p.id));
    return Promise.resolve([
      ...new Set([
        credential.ownerId,
        ...granted.map((g) => g.granteeId as string),
      ]),
    ]);
  }
  candidates(principalId: string, connectorIds?: readonly string[]) {
    const wanted = (c: StoredCredential) =>
      !connectorIds || connectorIds.includes(c.connectorId);
    const row = (c: StoredCredential): CredentialRow => ({
      connectorId: c.connectorId,
      credentialId: c.id,
      ownerId: c.ownerId,
      ownerDisplayName:
        this.principals.find((p) => p.id === c.ownerId)?.displayName ?? null,
      bifrostProviderKeyId: c.providerKeyId,
      updatedAt: c.updatedAt,
    });
    const own = this.credentials
      .filter((c) => c.ownerId === principalId && wanted(c))
      .map(row);
    const granted = this.grants
      .filter((g) => g.granteeId === principalId || g.granteeId === null)
      .flatMap((g) => {
        const c = this.credentials.find((c) => c.id === g.credentialId);
        return c && wanted(c)
          ? [
              {
                ...row(c),
                grant: {
                  id: g.id,
                  granteeId: g.granteeId,
                  createdAt: g.createdAt,
                },
              },
            ]
          : [];
      });
    return Promise.resolve([...own, ...granted]);
  }
  readFields(items: ReadonlyArray<{ credentialId: string }>) {
    return Promise.resolve(
      new Map(
        items.flatMap(({ credentialId }) => {
          const c = this.credentials.find((c) => c.id === credentialId);
          return c ? [[c.id, { ...c.fields }] as const] : [];
        }),
      ),
    );
  }
}
