import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, mock, test } from "node:test";
import { HttpError } from "@samu/server-kit";
import type {
  BifrostAdmin,
  CreateVirtualKey,
  UpdateVirtualKey,
} from "../src/bifrost.js";
import {
  CredentialService,
  type CredentialRow,
  type CredentialStore,
  type CredentialTx,
} from "../src/credentials.js";
import {
  GrantService,
  type GrantRecord,
  type GrantStore,
  type GrantTx,
  type PrincipalSummary,
} from "../src/grants.js";
import {
  resolveCredential,
  type GrantCandidate,
  type Resolution,
} from "../src/resolution.js";
import {
  VirtualKeyService,
  type ProvisioningStore,
  type ProvisioningTx,
  type StoredVirtualKey,
} from "../src/virtualKeys.js";

const ME = "00000000-0000-4000-8000-000000000001";
const OTHER = "00000000-0000-4000-8000-000000000002";
const THIRD = "00000000-0000-4000-8000-000000000003";
const UNKNOWN = "00000000-0000-4000-8000-0000000000ff";
const SECRET = "sk-test-secret-value-9876";

interface Credential {
  id: string;
  ownerId: string;
  connectorId: string;
  providerKeyId: string | null;
  fields: Record<string, string>;
}
interface Grant {
  id: string;
  credentialId: string;
  granteeId: string | null;
  createdAt: Date;
}

/**
 * One in-memory database behind every store interface the services use, so a grant made through GrantService is
 * seen by CredentialService (statuses, resolve) and VirtualKeyService (pins) exactly as it would be in Postgres.
 */
class World implements GrantStore, CredentialStore, ProvisioningStore {
  principals: PrincipalSummary[] = [
    { id: ME, displayName: "Me" },
    { id: OTHER, displayName: "Other Person" },
    { id: THIRD, displayName: null },
  ];
  credentials: Credential[] = [];
  grants: Grant[] = [];
  keys = new Map<string, StoredVirtualKey>();
  private clock = 0;

  /** Adds a credential for the owner, as a credential write would. */
  addCredential(ownerId: string, connectorId: string): string {
    const id = `cred-${this.credentials.length + 1}`;
    this.credentials.push({
      id,
      ownerId,
      connectorId,
      providerKeyId: connectorId === "anthropic" ? `pk-${id}` : null,
      fields: { apiKey: SECRET },
    });
    return id;
  }
  /** Adds a grant directly, with a creation time that increases with each call. */
  addGrant(credentialId: string, granteeId: string | null): string {
    const id = `grant-${this.grants.length + 1}`;
    this.grants.push({
      id,
      credentialId,
      granteeId,
      createdAt: new Date(Date.UTC(2026, 10, 1, 0, 0, ++this.clock)),
    });
    return id;
  }

  withPrincipalLock<T>(
    _principalId: string,
    fn: (tx: GrantTx & CredentialTx & ProvisioningTx) => Promise<T>,
  ): Promise<T> {
    return fn(this.tx);
  }

  listGrants(ownerId: string): Promise<GrantRecord[]> {
    return Promise.resolve(
      this.grants.flatMap((g) => {
        const credential = this.credentials.find(
          (c) => c.id === g.credentialId,
        );
        if (credential?.ownerId !== ownerId) return [];
        return [
          {
            id: g.id,
            connectorId: credential.connectorId,
            grantee: this.principals.find((p) => p.id === g.granteeId) ?? null,
            createdAt: g.createdAt,
          },
        ];
      }),
    );
  }
  listOtherPrincipals(excludeId: string) {
    return Promise.resolve(this.principals.filter((p) => p.id !== excludeId));
  }

  candidates(principalId: string, connectorIds?: readonly string[]) {
    const wanted = (c: Credential) =>
      !connectorIds || connectorIds.includes(c.connectorId);
    const row = (c: Credential): CredentialRow => ({
      connectorId: c.connectorId,
      credentialId: c.id,
      ownerId: c.ownerId,
      ownerDisplayName:
        this.principals.find((p) => p.id === c.ownerId)?.displayName ?? null,
      bifrostProviderKeyId: c.providerKeyId,
      updatedAt: new Date("2026-12-01T00:00:00Z"),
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

  /** The transaction: the three `Tx` interfaces over the same data. */
  private readonly tx: GrantTx & CredentialTx & ProvisioningTx = {
    getApiKeyCredential: (principalId, connectorId) => {
      const c = this.credentials.find(
        (c) => c.ownerId === principalId && c.connectorId === connectorId,
      );
      return Promise.resolve(
        c && { id: c.id, bifrostProviderKeyId: c.providerKeyId },
      );
    },
    saveApiKeyCredential: () => Promise.reject(new Error("unused")),
    deleteApiKeyCredential: (principalId, connectorId) => {
      const gone = this.credentials.find(
        (c) => c.ownerId === principalId && c.connectorId === connectorId,
      );
      this.credentials = this.credentials.filter((c) => c !== gone);
      // The schema cascades grants with their credential.
      this.grants = this.grants.filter((g) => g.credentialId !== gone?.id);
      return Promise.resolve();
    },
    getPrincipal: (id) =>
      Promise.resolve(this.principals.find((p) => p.id === id)),
    grantExists: (credentialId, granteeId) =>
      Promise.resolve(
        this.grants.some(
          (g) => g.credentialId === credentialId && g.granteeId === granteeId,
        ),
      ),
    insertGrant: (credentialId, granteeId) => {
      const id = this.addGrant(credentialId, granteeId);
      const grant = this.grants.find((g) => g.id === id) as Grant;
      return Promise.resolve({ id, createdAt: grant.createdAt });
    },
    getOwnedGrant: (ownerId, grantId) => {
      const grant = this.grants.find((g) => g.id === grantId);
      const credential = this.credentials.find(
        (c) => c.id === grant?.credentialId,
      );
      return Promise.resolve(
        grant && credential?.ownerId === ownerId
          ? {
              id: grant.id,
              credentialId: grant.credentialId,
              connectorId: credential.connectorId,
            }
          : undefined,
      );
    },
    deleteGrant: (grantId) => {
      this.grants = this.grants.filter((g) => g.id !== grantId);
      return Promise.resolve();
    },
    affectedPrincipalIds: (credentialId) => {
      const credential = this.credentials.find((c) => c.id === credentialId);
      if (!credential) return Promise.resolve([]);
      const granted = this.grants.filter(
        (g) => g.credentialId === credentialId,
      );
      if (granted.some((g) => g.granteeId === null))
        return Promise.resolve(this.principals.map((p) => p.id));
      return Promise.resolve([
        ...new Set([
          credential.ownerId,
          ...granted.map((g) => g.granteeId as string),
        ]),
      ]);
    },
    // The same resolution function the real store uses.
    resolveCredential: (principalId, connectorId) => {
      const own = this.credentials.find(
        (c) => c.ownerId === principalId && c.connectorId === connectorId,
      );
      const candidates = this.grants.flatMap((g): GrantCandidate[] => {
        const c = this.credentials.find((c) => c.id === g.credentialId);
        return c?.connectorId === connectorId &&
          (g.granteeId === principalId || g.granteeId === null)
          ? [
              {
                grantId: g.id,
                granteeId: g.granteeId,
                createdAt: g.createdAt,
                credentialId: c.id,
                ownerId: c.ownerId,
                bifrostProviderKeyId: c.providerKeyId,
              },
            ]
          : [];
      });
      return Promise.resolve<Resolution | undefined>(
        resolveCredential(
          own && {
            credentialId: own.id,
            ownerId: own.ownerId,
            bifrostProviderKeyId: own.providerKeyId,
          },
          candidates,
        ),
      );
    },
    getVirtualKey: (principalId) => {
      const key = this.keys.get(principalId);
      return Promise.resolve(key && { ...key });
    },
    saveVirtualKey: (principalId, key) => {
      this.keys.set(principalId, { ...key });
      return Promise.resolve();
    },
    setPinned: (principalId, pinned) => {
      const key = this.keys.get(principalId);
      if (key) key.pinnedProviderKeyId = pinned;
      return Promise.resolve();
    },
  };
}

class FakeBifrost implements BifrostAdmin {
  updates: Array<{ id: string; update: UpdateVirtualKey }> = [];
  failUpdates = false;
  createProviderKey = () => Promise.resolve();
  updateProviderKey = () => Promise.resolve();
  listProviderKeyIds = () => Promise.resolve([] as string[]);
  deleteProviderKey = () => Promise.resolve();
  getVirtualKey = () => Promise.reject(new Error("unused"));
  findVirtualKeysByName = () => Promise.resolve([]);
  deleteVirtualKey = () => Promise.resolve();
  createVirtualKey(_key: CreateVirtualKey) {
    return Promise.reject(new Error("unused"));
  }
  updateVirtualKey(id: string, update: UpdateVirtualKey) {
    if (this.failUpdates) return Promise.reject(new Error("bifrost down"));
    this.updates.push({ id, update });
    return Promise.resolve();
  }
}

function setup() {
  const world = new World();
  const bifrost = new FakeBifrost();
  const virtualKeys = new VirtualKeyService(world, bifrost, {
    defaultBudgetUsd: 25,
    defaultBudgetReset: "1M",
    allowedModels: ["model-a"],
  });
  const repinned: string[][] = [];
  const grants = new GrantService({
    store: world,
    virtualKeys: {
      repin: (ids) => {
        repinned.push([...ids].sort());
        return virtualKeys.repin(ids);
      },
    },
  });
  const credentials = new CredentialService({
    store: world,
    bifrost,
    virtualKeys,
    allowedModels: ["model-a"],
    upstreamUrls: { CONSTELLATION_MCP_URL: undefined },
  });
  /** Gives a principal an existing virtual key, pinned (or deactivated with null). */
  const giveKey = (principalId: string, pinned: string | null) =>
    world.keys.set(principalId, {
      bifrostVirtualKeyId: `vk-${principalId.slice(-2)}`,
      value: "sk-bf-x",
      pinnedProviderKeyId: pinned,
    });
  return { world, bifrost, grants, credentials, repinned, giveKey };
}

async function failure(promise: Promise<unknown>): Promise<HttpError> {
  try {
    await promise;
  } catch (e) {
    assert.ok(e instanceof HttpError, `expected HttpError, got ${String(e)}`);
    return e;
  }
  assert.fail("expected a rejection");
}

let logs: string[];
beforeEach(() => {
  logs = [];
  mock.method(console, "log", (line: string) => void logs.push(line));
});
afterEach(() => mock.restoreAll());

describe("GrantService.create", () => {
  test("grants to a principal and answers in the GET shape", async () => {
    const { world, grants } = setup();
    world.addCredential(ME, "brave");
    const view = await grants.create(ME, {
      connector: "brave",
      grantee: OTHER,
    });
    assert.deepEqual(view, {
      id: "grant-1",
      connector: "brave",
      grantee: { id: OTHER, displayName: "Other Person" },
      createdAt: "2026-11-01T00:00:01.000Z",
    });
    assert.equal(world.grants.length, 1);
  });

  test("grants to everyone", async () => {
    const { world, grants } = setup();
    world.addCredential(ME, "brave");
    const view = await grants.create(ME, {
      connector: "brave",
      grantee: "everyone",
    });
    assert.equal(view.grantee, "everyone");
    assert.equal(world.grants[0]?.granteeId, null);
  });

  test("a body without string connector and grantee is 400 invalid_body", async () => {
    const { grants } = setup();
    for (const body of [
      {},
      { connector: "brave" },
      { connector: 1, grantee: OTHER },
      { connector: "brave", grantee: null },
    ])
      assert.equal(
        (await failure(grants.create(ME, body))).reason,
        "invalid_body",
      );
  });

  test("validates in the contract's order", async () => {
    const { world, grants } = setup();
    const reason = async (connector: string, grantee: string) =>
      (await failure(grants.create(ME, { connector, grantee }))).reason;
    // Nothing set yet: the connector is judged first, then shareability, then the credential, then the grantee.
    assert.equal(await reason("nope", UNKNOWN), "unknown_connector");
    assert.equal(await reason("constellation", UNKNOWN), "not_shareable");
    assert.equal(await reason("brave", UNKNOWN), "no_credential");
    world.addCredential(ME, "brave");
    assert.equal(await reason("brave", UNKNOWN), "invalid_grantee");
  });

  test("a grantee that is unknown, the caller, or not a uuid is 400 invalid_grantee", async () => {
    const { world, grants } = setup();
    world.addCredential(ME, "brave");
    for (const grantee of [
      UNKNOWN,
      ME,
      "not-a-uuid",
      "",
      "0000000A-0000-4000-8000-000000000002",
      "Everyone",
    ])
      assert.equal(
        (await failure(grants.create(ME, { connector: "brave", grantee })))
          .reason,
        "invalid_grantee",
        grantee,
      );
    assert.deepEqual(world.grants, []);
  });

  test("a second identical grant is 409 grant_exists, for a principal and for everyone", async () => {
    const { world, grants } = setup();
    world.addCredential(ME, "brave");
    for (const grantee of [OTHER, "everyone"]) {
      await grants.create(ME, { connector: "brave", grantee });
      assert.equal(
        (await failure(grants.create(ME, { connector: "brave", grantee })))
          .reason,
        "grant_exists",
      );
    }
    assert.equal(world.grants.length, 2);
  });

  test("someone else's credential doesn't count as the caller's own", async () => {
    const { world, grants } = setup();
    world.addCredential(OTHER, "brave");
    assert.equal(
      (await failure(grants.create(ME, { connector: "brave", grantee: THIRD })))
        .reason,
      "no_credential",
    );
  });

  test("a non-Anthropic grant touches no virtual key", async () => {
    const { world, grants, repinned, bifrost } = setup();
    world.addCredential(ME, "brave");
    await grants.create(ME, { connector: "brave", grantee: "everyone" });
    assert.deepEqual(repinned, []);
    assert.deepEqual(bifrost.updates, []);
  });

  test("logs principal, connector and grant id, never a value", async () => {
    const { world, grants } = setup();
    world.addCredential(ME, "brave");
    await grants.create(ME, { connector: "brave", grantee: OTHER });
    const output = logs.join("\n");
    assert.match(output, /grant_created/);
    assert.match(output, /grant-1/);
    assert.ok(!output.includes(SECRET));
  });
});

describe("GrantService.create for anthropic", () => {
  test("re-pins the grantee's virtual key to the owner's provider key", async () => {
    const { world, grants, repinned, bifrost, giveKey } = setup();
    world.addCredential(ME, "anthropic");
    giveKey(OTHER, null);
    await grants.create(ME, { connector: "anthropic", grantee: OTHER });
    assert.deepEqual(repinned, [[ME, OTHER].sort()]);
    assert.deepEqual(bifrost.updates, [
      {
        id: "vk-02",
        update: {
          providerKeyIds: ["pk-cred-1"],
          allowedModels: ["model-a"],
          isActive: true,
        },
      },
    ]);
    assert.equal(world.keys.get(OTHER)?.pinnedProviderKeyId, "pk-cred-1");
  });

  test("a wildcard grant re-pins every principal", async () => {
    const { world, grants, repinned } = setup();
    world.addCredential(ME, "anthropic");
    await grants.create(ME, { connector: "anthropic", grantee: "everyone" });
    assert.deepEqual(repinned, [[ME, OTHER, THIRD].sort()]);
  });

  test("a grantee with their own key keeps it", async () => {
    const { world, grants, bifrost, giveKey } = setup();
    world.addCredential(ME, "anthropic");
    world.addCredential(OTHER, "anthropic");
    giveKey(OTHER, "pk-cred-2");
    await grants.create(ME, { connector: "anthropic", grantee: OTHER });
    assert.deepEqual(bifrost.updates, []);
    assert.equal(world.keys.get(OTHER)?.pinnedProviderKeyId, "pk-cred-2");
  });

  test("a failed re-pin is 502 bifrost_unavailable and the grant stays", async () => {
    const { world, grants, bifrost, giveKey } = setup();
    world.addCredential(ME, "anthropic");
    giveKey(OTHER, null);
    bifrost.failUpdates = true;
    const e = await failure(
      grants.create(ME, { connector: "anthropic", grantee: OTHER }),
    );
    assert.equal(e.status, 502);
    assert.equal(e.reason, "bifrost_unavailable");
    assert.equal(world.grants.length, 1);
  });
});

describe("GrantService.revoke", () => {
  test("removes the grant; the grantee's connector is available again", async () => {
    const { world, grants, credentials } = setup();
    const credential = world.addCredential(ME, "brave");
    const grantId = world.addGrant(credential, OTHER);
    await grants.revoke(ME, grantId);
    assert.deepEqual(world.grants, []);
    const brave = (await credentials.listConnectors(OTHER)).find(
      (c) => c.id === "brave",
    );
    assert.equal(brave?.status, "available");
    assert.match(logs.join("\n"), /grant_revoked/);
  });

  test("a missing grant, someone else's grant and a grant made to the caller are all the same 404", async () => {
    const { world, grants } = setup();
    const credential = world.addCredential(OTHER, "brave");
    const madeToMe = world.addGrant(credential, ME);
    const errors = await Promise.all(
      ["nonexistent", madeToMe].map((id) => failure(grants.revoke(ME, id))),
    );
    for (const e of errors) {
      assert.equal(e.status, 404);
      assert.equal(e.reason, "not_found");
    }
    assert.equal(errors[0]?.message, errors[1]?.message);
    assert.equal(world.grants.length, 1, "nothing was removed");
  });

  test("anthropic: the grantee's virtual key is deactivated, not deleted", async () => {
    const { world, grants, bifrost, giveKey } = setup();
    const credential = world.addCredential(ME, "anthropic");
    const grantId = world.addGrant(credential, OTHER);
    giveKey(OTHER, "pk-cred-1");
    await grants.revoke(ME, grantId);
    assert.deepEqual(bifrost.updates, [
      { id: "vk-02", update: { isActive: false } },
    ]);
    assert.equal(world.keys.get(OTHER)?.pinnedProviderKeyId, null);
  });

  test("anthropic: revoking one grant leaves a wildcard serving the grantee", async () => {
    const { world, grants, bifrost, giveKey } = setup();
    const credential = world.addCredential(ME, "anthropic");
    const explicit = world.addGrant(credential, OTHER);
    world.addGrant(credential, null);
    giveKey(OTHER, "pk-cred-1");
    await grants.revoke(ME, explicit);
    assert.deepEqual(bifrost.updates, []);
    assert.equal(world.keys.get(OTHER)?.pinnedProviderKeyId, "pk-cred-1");
  });

  test("anthropic: a failed re-pin is 502 and the grant is gone", async () => {
    const { world, grants, bifrost, giveKey } = setup();
    const credential = world.addCredential(ME, "anthropic");
    const grantId = world.addGrant(credential, OTHER);
    giveKey(OTHER, "pk-cred-1");
    bifrost.failUpdates = true;
    assert.equal(
      (await failure(grants.revoke(ME, grantId))).reason,
      "bifrost_unavailable",
    );
    assert.deepEqual(world.grants, []);
  });
});

describe("GrantService.list", () => {
  test("lists grants on the caller's own credentials only, never those made to the caller", async () => {
    const { world, grants } = setup();
    const mine = world.addCredential(ME, "brave");
    const theirs = world.addCredential(OTHER, "pirate_weather");
    world.addGrant(mine, OTHER);
    world.addGrant(mine, null);
    world.addGrant(theirs, ME);
    world.addGrant(theirs, null);
    const { grants: listed } = await grants.list(ME);
    assert.deepEqual(listed, [
      {
        id: "grant-1",
        connector: "brave",
        grantee: { id: OTHER, displayName: "Other Person" },
        createdAt: "2026-11-01T00:00:01.000Z",
      },
      {
        id: "grant-2",
        connector: "brave",
        grantee: "everyone",
        createdAt: "2026-11-01T00:00:02.000Z",
      },
    ]);
  });

  test("lists every other principal, never the caller, with names cleaned", async () => {
    const { world, grants } = setup();
    world.principals[1] = {
      id: OTHER,
      displayName: "Ann‮​Bo\nb\u0007",
    };
    const { principals } = await grants.list(ME);
    assert.deepEqual(principals, [
      { id: OTHER, displayName: "AnnBo b" },
      { id: THIRD, displayName: null },
    ]);
  });

  test("a grantee's cleaned name appears in grants too", async () => {
    const { world, grants } = setup();
    world.principals[1] = { id: OTHER, displayName: "Eve‮" };
    world.addGrant(world.addCredential(ME, "brave"), OTHER);
    const { grants: listed } = await grants.list(ME);
    assert.deepEqual(listed[0]?.grantee, { id: OTHER, displayName: "Eve" });
  });
});

describe("grants and resolution", () => {
  test("a grant shows as shared in the grantee's connectors, with the owner's name", async () => {
    const { world, grants, credentials } = setup();
    world.addCredential(ME, "brave");
    await grants.create(ME, { connector: "brave", grantee: OTHER });
    const statusOf = async (who: string) =>
      (await credentials.listConnectors(who)).find((c) => c.id === "brave");
    assert.equal((await statusOf(OTHER))?.status, "shared");
    assert.deepEqual((await statusOf(OTHER))?.sharedBy, { displayName: "Me" });
    assert.equal((await statusOf(THIRD))?.status, "available");
    assert.equal((await statusOf(ME))?.status, "own");
  });

  test("POST /internal/resolve serves the granted credential, and stops after revoke", async () => {
    const { world, grants, credentials } = setup();
    world.addCredential(ME, "brave");
    const { id } = await grants.create(ME, {
      connector: "brave",
      grantee: OTHER,
    });
    const { resolved } = await credentials.resolve(OTHER, ["brave"]);
    assert.deepEqual(resolved.brave?.fields, { apiKey: SECRET });
    assert.equal(resolved.brave?.credentialId, "cred-1");
    await grants.revoke(ME, id);
    assert.deepEqual(
      (await credentials.resolve(OTHER, ["brave"])).resolved,
      {},
    );
  });

  test("an explicit grant beats an older wildcard; among explicit grants the oldest wins", async () => {
    const { world, credentials } = setup();
    const wildcard = world.addCredential(ME, "brave");
    const explicit = world.addCredential(THIRD, "brave");
    world.addGrant(wildcard, null);
    world.addGrant(explicit, OTHER);
    const sourceCred = async () =>
      (await credentials.resolve(OTHER, ["brave"])).resolved.brave
        ?.credentialId;
    assert.equal(await sourceCred(), explicit);
  });

  test("among explicit grants from different owners, the oldest wins", async () => {
    const { world, credentials } = setup();
    const older = world.addCredential(THIRD, "brave");
    const newer = world.addCredential(ME, "brave");
    world.addGrant(older, OTHER);
    world.addGrant(newer, OTHER);
    assert.equal(
      (await credentials.resolve(OTHER, ["brave"])).resolved.brave
        ?.credentialId,
      older,
    );
  });

  test("an own credential beats any grant", async () => {
    const { world, credentials } = setup();
    const theirs = world.addCredential(ME, "brave");
    const own = world.addCredential(OTHER, "brave");
    world.addGrant(theirs, OTHER);
    assert.equal(
      (await credentials.resolve(OTHER, ["brave"])).resolved.brave
        ?.credentialId,
      own,
    );
  });

  test("deleting the credential removes its grants", async () => {
    const { world, grants, credentials } = setup();
    world.addCredential(ME, "brave");
    await grants.create(ME, { connector: "brave", grantee: OTHER });
    await credentials.remove(ME, "brave");
    assert.deepEqual(world.grants, []);
    assert.deepEqual((await grants.list(ME)).grants, []);
    assert.deepEqual(
      (await credentials.resolve(OTHER, ["brave"])).resolved,
      {},
    );
  });
});
