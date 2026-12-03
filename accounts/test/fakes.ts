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
  ResolvedCredential,
  CredentialRow,
  CredentialStore,
  CredentialTx,
} from "../src/credentials.js";
import type {
  ClaimedPending,
  ConnectStore,
  NewConnection,
  NewPending,
} from "../src/connect.js";
import type { PrincipalSummary } from "../src/grants.js";
import type {
  Discovery,
  Endpoints,
  OAuthProvider,
  TokenSet,
} from "../src/oauth.js";
import type {
  ConnectionRecord,
  ConnectionTx,
  OAuthConnectionStore,
} from "../src/oauthConnections.js";
import { CLIENT_ID, ISSUER, UPSTREAM } from "./oauthFixtures.js";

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

/**
 * In-memory store for pending OAuth flows and connections, with the semantics the services rely on: a state is
 * claimed once and only before it expires, saving replaces the principal's connection for the connector under
 * the same id, and `withConnectionLock` (which `saveConnection` also takes, as the real store does) runs one
 * transaction at a time per principal and connector.
 */
export class FakeOAuthStore implements ConnectStore, OAuthConnectionStore {
  pendings: Array<NewPending & { usedAt?: Date }> = [];
  connections: ConnectionRecord[] = [];
  /** How many times a lock was taken, to show that a fresh token needs none. */
  lockCount = 0;
  private seq = 0;
  private readonly tails = new Map<string, Promise<unknown>>();

  /** Runs `fn` after everything queued before it for the same principal and connector. */
  private serialized<T>(
    principalId: string,
    connectorId: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    const key = `${principalId}:${connectorId}`;
    const run = (this.tails.get(key) ?? Promise.resolve()).then(fn);
    this.tails.set(
      key,
      run.catch(() => undefined),
    );
    return run;
  }

  insertPending(pending: NewPending) {
    this.pendings.push({ ...pending });
    return Promise.resolve();
  }

  claimPending(stateHash: Buffer, now: Date) {
    const found = this.pendings.find(
      (p) =>
        p.stateHash.equals(stateHash) &&
        p.usedAt === undefined &&
        p.expiresAt > now,
    );
    if (!found) return Promise.resolve(undefined);
    found.usedAt = now;
    const {
      stateHash: _hash,
      expiresAt: _expires,
      usedAt: _used,
      ...rest
    } = found;
    return Promise.resolve(rest satisfies ClaimedPending);
  }

  saveConnection(connection: NewConnection) {
    return this.serialized(connection.principalId, connection.connectorId, () =>
      Promise.resolve(this.replaceConnection(connection)),
    );
  }

  private replaceConnection(connection: NewConnection) {
    const existing = this.connections.find(
      (c) =>
        c.ownerId === connection.principalId &&
        c.connectorId === connection.connectorId,
    );
    const replaced = existing && {
      issuer: existing.issuer,
      revocationEndpoint: existing.revocationEndpoint,
      refreshToken: existing.refreshToken,
      accessToken: existing.accessToken,
    };
    const record: ConnectionRecord = {
      id: existing?.id ?? `conn-${++this.seq}`,
      ownerId: connection.principalId,
      connectorId: connection.connectorId,
      status: "active",
      accessToken: connection.tokens.accessToken,
      refreshToken: connection.tokens.refreshToken,
      scope: connection.tokens.scope,
      accessTokenExpiresAt: connection.tokens.expiresAt,
      issuer: connection.issuer,
      tokenEndpoint: connection.tokenEndpoint,
      resource: connection.resource,
      clientId: connection.clientId,
      revocationEndpoint: connection.revocationEndpoint,
      updatedAt: new Date("2026-12-02T10:00:00Z"),
    };
    this.connections = [
      ...this.connections.filter((c) => c !== existing),
      record,
    ];
    return replaced;
  }

  /** Adds a connection directly, active by default, expiring in an hour from the fake clock's noon. */
  addConnection(
    ownerId: string,
    connectorId: string,
    overrides: Partial<ConnectionRecord> = {},
  ): ConnectionRecord {
    const record: ConnectionRecord = {
      id: `conn-${++this.seq}`,
      ownerId,
      connectorId,
      status: "active",
      accessToken: "access-1",
      refreshToken: "refresh-1",
      scope: "relay offline_access",
      accessTokenExpiresAt: new Date("2026-12-02T13:00:00Z"),
      issuer: ISSUER,
      tokenEndpoint: `${ISSUER}/token`,
      resource: UPSTREAM,
      clientId: CLIENT_ID,
      revocationEndpoint: `${ISSUER}/revoke`,
      updatedAt: new Date("2026-12-02T10:00:00Z"),
      ...overrides,
    };
    this.connections.push(record);
    return record;
  }

  getConnection(principalId: string, connectorId: string) {
    const found = this.connections.find(
      (c) => c.ownerId === principalId && c.connectorId === connectorId,
    );
    return Promise.resolve(found && { ...found });
  }

  listConnections(principalId: string) {
    return Promise.resolve(
      this.connections
        .filter((c) => c.ownerId === principalId)
        .map(({ connectorId, status, resource, updatedAt }) => ({
          connectorId,
          status,
          resource,
          updatedAt,
        })),
    );
  }

  withConnectionLock<T>(
    principalId: string,
    connectorId: string,
    fn: (tx: ConnectionTx) => Promise<T>,
  ): Promise<T> {
    return this.serialized(principalId, connectorId, async () => {
      this.lockCount++;
      const snapshot = this.connections.map((c) => ({ ...c }));
      const find = () =>
        this.connections.find(
          (c) => c.ownerId === principalId && c.connectorId === connectorId,
        );
      try {
        return await fn({
          get: () => {
            const c = find();
            return Promise.resolve(c && { ...c });
          },
          saveTokens: (tokens) => {
            const c = find();
            if (c) {
              c.accessToken = tokens.accessToken;
              c.refreshToken = tokens.refreshToken ?? c.refreshToken;
              c.accessTokenExpiresAt = tokens.expiresAt;
            }
            return Promise.resolve();
          },
          markNeedsReconnect: () => {
            const c = find();
            if (c) c.status = "needs_reconnect";
            return Promise.resolve();
          },
          delete: () => {
            this.connections = this.connections.filter((c) => c !== find());
            return Promise.resolve();
          },
        });
      } catch (e) {
        this.connections = snapshot;
        throw e;
      }
    });
  }
}

/** An OAuth provider whose answers a test sets; records what it was asked. */
export class FakeOAuthProvider implements OAuthProvider {
  readonly clientId = CLIENT_ID;
  refreshes: Array<{ connection: Endpoints; refreshToken: string }> = [];
  revocations: Array<{ token: string; kind: string; endpoint: string }> = [];
  refreshResult: () => Promise<TokenSet> = () =>
    Promise.resolve({
      accessToken: "access-2",
      refreshToken: "refresh-2",
      scope: undefined,
      expiresAt: new Date("2026-12-02T13:30:00Z"),
    });
  revokeFails = false;

  discover(): Promise<Discovery> {
    return Promise.reject(new Error("unused"));
  }
  newPkce() {
    return Promise.reject(new Error("unused"));
  }
  authorizationUrl(): string {
    throw new Error("unused");
  }
  exchange(): Promise<TokenSet> {
    return Promise.reject(new Error("unused"));
  }
  refresh(connection: Endpoints, refreshToken: string) {
    this.refreshes.push({ connection, refreshToken });
    return this.refreshResult();
  }
  revoke(
    connection: { revocationEndpoint: string },
    token: string,
    kind: string,
  ) {
    this.revocations.push({
      token,
      kind,
      endpoint: connection.revocationEndpoint,
    });
    return this.revokeFails
      ? Promise.reject(new Error("revoke down"))
      : Promise.resolve();
  }
}

/** The fields of a resolved API-key entry; undefined for no entry or an OAuth one. */
export function apiKeyFields(
  entry: ResolvedCredential | undefined,
): Record<string, string> | undefined {
  return entry?.auth === "api_key" ? entry.fields : undefined;
}
