import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type {
  BifrostAdmin,
  CreateVirtualKey,
  UpdateVirtualKey,
} from "../src/bifrost.js";
import { HttpError } from "@samu/server-kit";
import type { Resolution } from "../src/resolution.js";
import {
  VirtualKeyService,
  type ProvisioningStore,
  type ProvisioningTx,
  type StoredVirtualKey,
} from "../src/virtualKeys.js";

const defaults = {
  defaultBudgetUsd: 25,
  defaultBudgetReset: "1M",
  allowedModels: ["model-a"],
};

class FakeBifrost implements BifrostAdmin {
  created: CreateVirtualKey[] = [];
  updates: Array<{ id: string; update: UpdateVirtualKey }> = [];
  failUpdates = false;
  /** Virtual keys that already exist in Bifrost, by id. */
  existing = new Map<string, string>();
  deleted: string[] = [];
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
  createProviderKey = () => Promise.resolve();
  updateProviderKey = () => Promise.resolve();
  listProviderKeyIds = () => Promise.resolve([] as string[]);
  deleteProviderKey = () => Promise.resolve();
  getVirtualKey = () => Promise.reject(new Error("unused"));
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

/** In-memory store. Locks are recorded and held, so tests can see two requests for one principal serialize. */
class FakeStore implements ProvisioningStore, ProvisioningTx {
  resolutions = new Map<string, Resolution>();
  keys = new Map<string, StoredVirtualKey>();
  lockOrder: string[] = [];
  private queue: Promise<unknown> = Promise.resolve();

  async withPrincipalLock<T>(
    principalId: string,
    fn: (tx: ProvisioningTx) => Promise<T>,
  ): Promise<T> {
    const run = this.queue.then(async () => {
      this.lockOrder.push(`start ${principalId}`);
      try {
        return await fn(this);
      } finally {
        this.lockOrder.push(`end ${principalId}`);
      }
    });
    this.queue = run.catch(() => undefined);
    return run;
  }
  resolveCredential(principalId: string) {
    return Promise.resolve(this.resolutions.get(principalId));
  }
  getVirtualKey(principalId: string) {
    const key = this.keys.get(principalId);
    return Promise.resolve(key && { ...key });
  }
  saveVirtualKey(principalId: string, key: StoredVirtualKey) {
    this.keys.set(principalId, { ...key });
    return Promise.resolve();
  }
  setPinned(principalId: string, pinned: string | null) {
    const key = this.keys.get(principalId);
    if (key) key.pinnedProviderKeyId = pinned;
    return Promise.resolve();
  }
}

function resolution(
  providerKeyId: string | null,
  source: Resolution["source"] = "own",
): Resolution {
  return {
    credentialId: "cred-1",
    ownerId: "owner",
    bifrostProviderKeyId: providerKeyId,
    source,
  };
}

function setup() {
  const store = new FakeStore();
  const bifrost = new FakeBifrost();
  return {
    store,
    bifrost,
    service: new VirtualKeyService(store, bifrost, defaults),
  };
}

describe("VirtualKeyService.lookup", () => {
  test("creates a key on first lookup: named for the principal, pinned, with the default budget and models", async () => {
    const { store, bifrost, service } = setup();
    store.resolutions.set("p1", resolution("pk-1"));
    assert.equal(await service.lookup("p1"), "sk-bf-generated");
    assert.deepEqual(bifrost.created, [
      {
        name: "samu-p1",
        providerKeyIds: ["pk-1"],
        allowedModels: ["model-a"],
        budget: { maxLimit: 25, resetDuration: "1M" },
      },
    ]);
    assert.deepEqual(store.keys.get("p1"), {
      bifrostVirtualKeyId: "bf-vk-1",
      value: "sk-bf-generated",
      pinnedProviderKeyId: "pk-1",
    });
  });

  test("deletes a leftover Bifrost key with the principal's name before creating, and logs only ids", async () => {
    const { store, bifrost, service } = setup();
    store.resolutions.set("p1", resolution("pk-1"));
    bifrost.existing.set("orphan-1", "samu-p1");
    bifrost.existing.set("orphan-2", "samu-p1");
    bifrost.existing.set("someone-else", "samu-p2");
    const lines: string[] = [];
    const original = console.log;
    console.log = (line: string) => void lines.push(line);
    try {
      assert.equal(await service.lookup("p1"), "sk-bf-generated");
    } finally {
      console.log = original;
    }
    assert.deepEqual(bifrost.deleted, ["orphan-1", "orphan-2"]);
    assert.equal(bifrost.created.length, 1);
    const orphanLogs = lines
      .map((l) => JSON.parse(l) as Record<string, unknown>)
      .filter((l) => l.event === "virtual_key_orphan_deleted");
    assert.deepEqual(
      orphanLogs.map((l) => [l.principalId, l.virtualKeyId]),
      [
        ["p1", "orphan-1"],
        ["p1", "orphan-2"],
      ],
    );
    assert.ok(!lines.some((l) => l.includes("sk-bf")));
  });

  test("no leftover key means no delete", async () => {
    const { store, bifrost, service } = setup();
    store.resolutions.set("p1", resolution("pk-1"));
    await service.lookup("p1");
    assert.deepEqual(bifrost.deleted, []);
  });

  test("a failed delete fails the lookup before a key is created or stored", async () => {
    const { store, bifrost, service } = setup();
    store.resolutions.set("p1", resolution("pk-1"));
    bifrost.existing.set("orphan-1", "samu-p1");
    bifrost.deleteVirtualKey = () => Promise.reject(new Error("bifrost down"));
    await assert.rejects(service.lookup("p1"), /bifrost down/);
    assert.equal(bifrost.created.length, 0);
    assert.equal(store.keys.size, 0);
  });

  test("an up-to-date key is returned without touching Bifrost", async () => {
    const { store, bifrost, service } = setup();
    store.resolutions.set("p1", resolution("pk-1"));
    store.keys.set("p1", {
      bifrostVirtualKeyId: "bf-1",
      value: "sk-bf-existing",
      pinnedProviderKeyId: "pk-1",
    });
    assert.equal(await service.lookup("p1"), "sk-bf-existing");
    assert.equal(bifrost.created.length + bifrost.updates.length, 0);
  });

  test("re-pins a key pointing at a different provider key", async () => {
    const { store, bifrost, service } = setup();
    store.resolutions.set("p1", resolution("pk-new", "grant"));
    store.keys.set("p1", {
      bifrostVirtualKeyId: "bf-1",
      value: "sk-bf-existing",
      pinnedProviderKeyId: "pk-old",
    });
    assert.equal(await service.lookup("p1"), "sk-bf-existing");
    assert.deepEqual(bifrost.updates, [
      {
        id: "bf-1",
        update: {
          providerKeyIds: ["pk-new"],
          allowedModels: ["model-a"],
          isActive: true,
        },
      },
    ]);
    assert.equal(store.keys.get("p1")?.pinnedProviderKeyId, "pk-new");
  });

  test("reactivates a deactivated key when access comes back", async () => {
    const { store, bifrost, service } = setup();
    store.resolutions.set("p1", resolution("pk-1"));
    store.keys.set("p1", {
      bifrostVirtualKeyId: "bf-1",
      value: "sk-bf-existing",
      pinnedProviderKeyId: null,
    });
    await service.lookup("p1");
    assert.equal(bifrost.updates[0]?.update.isActive, true);
    assert.deepEqual(bifrost.updates[0]?.update.providerKeyIds, ["pk-1"]);
    assert.equal(store.keys.get("p1")?.pinnedProviderKeyId, "pk-1");
  });

  test("with nothing resolving: deactivates an active key and answers 403 no_model_access", async () => {
    const { store, bifrost, service } = setup();
    store.keys.set("p1", {
      bifrostVirtualKeyId: "bf-1",
      value: "sk-bf-existing",
      pinnedProviderKeyId: "pk-1",
    });
    await assert.rejects(
      service.lookup("p1"),
      (e) =>
        e instanceof HttpError &&
        e.status === 403 &&
        e.reason === "no_model_access",
    );
    assert.deepEqual(bifrost.updates, [
      { id: "bf-1", update: { isActive: false } },
    ]);
    assert.equal(store.keys.get("p1")?.pinnedProviderKeyId, null);

    await assert.rejects(service.lookup("p1"), HttpError);
    assert.equal(
      bifrost.updates.length,
      1,
      "already deactivated: no second call",
    );
  });

  test("with nothing resolving and no key, it is a plain 403 and Bifrost is not called", async () => {
    const { bifrost, service } = setup();
    await assert.rejects(service.lookup("p1"), HttpError);
    assert.equal(bifrost.created.length + bifrost.updates.length, 0);
  });

  test("a resolved credential with no provider key is an error, not a deactivation", async () => {
    const { store, service } = setup();
    store.resolutions.set("p1", resolution(null));
    await assert.rejects(service.lookup("p1"), /no Bifrost provider key/);
  });

  test("the stored pin is left alone when Bifrost fails, so the next lookup retries", async () => {
    const { store, bifrost, service } = setup();
    store.resolutions.set("p1", resolution("pk-new"));
    store.keys.set("p1", {
      bifrostVirtualKeyId: "bf-1",
      value: "v",
      pinnedProviderKeyId: "pk-old",
    });
    bifrost.failUpdates = true;
    await assert.rejects(service.lookup("p1"), /bifrost down/);
    assert.equal(store.keys.get("p1")?.pinnedProviderKeyId, "pk-old");
  });

  test("concurrent first lookups for one principal create one key", async () => {
    const { store, bifrost, service } = setup();
    store.resolutions.set("p1", resolution("pk-1"));
    const values = await Promise.all([
      service.lookup("p1"),
      service.lookup("p1"),
    ]);
    assert.deepEqual(values, ["sk-bf-generated", "sk-bf-generated"]);
    assert.equal(bifrost.created.length, 1);
    assert.deepEqual(store.lockOrder, [
      "start p1",
      "end p1",
      "start p1",
      "end p1",
    ]);
  });
});

describe("VirtualKeyService.repin", () => {
  test("updates existing keys, deactivates the ones that lost access, and creates none", async () => {
    const { store, bifrost, service } = setup();
    store.resolutions.set("a", resolution("pk-b"));
    store.keys.set("a", {
      bifrostVirtualKeyId: "bf-a",
      value: "va",
      pinnedProviderKeyId: "pk-a",
    });
    store.keys.set("b", {
      bifrostVirtualKeyId: "bf-b",
      value: "vb",
      pinnedProviderKeyId: "pk-b",
    });
    store.resolutions.set("c", resolution("pk-c")); // no key yet

    await service.repin(["a", "b", "c"]);

    assert.equal(store.keys.get("a")?.pinnedProviderKeyId, "pk-b");
    assert.equal(store.keys.get("b")?.pinnedProviderKeyId, null);
    assert.equal(store.keys.has("c"), false);
    assert.equal(bifrost.created.length, 0);
    assert.deepEqual(
      bifrost.updates.map((u) => u.id),
      ["bf-a", "bf-b"],
    );
  });

  test("a failure for one principal does not stop the others, and is reported", async () => {
    const { store, bifrost, service } = setup();
    for (const id of ["a", "b"]) {
      store.resolutions.set(id, resolution("pk-new"));
      store.keys.set(id, {
        bifrostVirtualKeyId: `bf-${id}`,
        value: "v",
        pinnedProviderKeyId: "pk-old",
      });
    }
    const original = bifrost.updateVirtualKey.bind(bifrost);
    bifrost.updateVirtualKey = (id, update) =>
      id === "bf-a" ? Promise.reject(new Error("boom")) : original(id, update);

    await assert.rejects(service.repin(["a", "b"]), AggregateError);
    assert.equal(store.keys.get("b")?.pinnedProviderKeyId, "pk-new");
    assert.equal(store.keys.get("a")?.pinnedProviderKeyId, "pk-old");
  });
});
