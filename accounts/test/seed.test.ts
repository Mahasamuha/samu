import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type {
  BifrostAdmin,
  CreateProviderKey,
  UpdateVirtualKey,
} from "../src/bifrost.js";
import type { Principal } from "../src/principals.js";
import { seedOwner, type SeedStore, type SeedTx } from "../src/seed.js";
import type { StoredVirtualKey } from "../src/virtualKeys.js";

const principal: Principal = {
  id: "owner-id",
  subject: "sub-1",
  displayName: null,
  profileCheckedAt: null,
  createdAt: new Date(),
  lastSeenAt: new Date(),
};

/** A store and Bifrost that behave like the real ones across reruns, recording the order of writes. */
function setup(
  failing: "createProviderKey" | "updateVirtualKey" | null = null,
) {
  const writes: string[] = [];
  let credential:
    | {
        id: string;
        fields: Record<string, string>;
        providerKeyId: string | null;
      }
    | undefined;
  const keys: StoredVirtualKey[] = [];
  const created: CreateProviderKey[] = [];
  const updates: Array<{ id: string; update: UpdateVirtualKey }> = [];
  const tx = {
    getApiKeyCredential: () =>
      Promise.resolve(
        credential && {
          id: credential.id,
          bifrostProviderKeyId: credential.providerKeyId,
        },
      ),
    saveApiKeyCredential: (
      _p: string,
      _c: string,
      fields: Record<string, string>,
      providerKeyId: string | null,
    ) => {
      writes.push(`credential ${providerKeyId ?? "none"}`);
      credential = { id: credential?.id ?? "cred-id", fields, providerKeyId };
      return Promise.resolve({ id: credential.id, updatedAt: new Date() });
    },
    saveVirtualKey: (_p: string, key: StoredVirtualKey) => {
      writes.push("virtual key");
      keys.push(key);
      return Promise.resolve();
    },
  } as unknown as SeedTx;
  const store: SeedStore = { withPrincipalLock: (_id, fn) => fn(tx) };
  const bifrost = {
    deleteProviderKey: (id: string) => {
      writes.push(`bifrost delete ${id}`);
      return Promise.resolve();
    },
    createProviderKey: (key: CreateProviderKey) => {
      writes.push("bifrost create provider key");
      if (failing === "createProviderKey")
        return Promise.reject(new Error("rejected"));
      created.push(key);
      return Promise.resolve();
    },
    updateVirtualKey: (id: string, update: UpdateVirtualKey) => {
      writes.push("bifrost update");
      if (failing === "updateVirtualKey")
        return Promise.reject(new Error("no such key"));
      updates.push({ id, update });
      return Promise.resolve();
    },
  } as unknown as BifrostAdmin;
  const deps = {
    principals: { upsertBySubject: () => Promise.resolve(principal) },
    store,
    bifrost,
    defaults: { allowedModels: ["model-a"] },
  };
  return { deps, writes, keys, created, updates, credential: () => credential };
}

/** A well-formed Anthropic key distinguished by its label. */
const anthropicKey = (label: string) => `sk-ant-${label}-0123456789abcdefghij`;

const input = {
  subject: "sub-1",
  anthropicApiKey: anthropicKey("x"),
  virtualKeyId: "vk-phone",
  virtualKeyValue: "sk-bf-existing",
};

describe("seedOwner", () => {
  test("creates a new provider key from the literal value, never the config-defined one, and re-pins the adopted key to it", async () => {
    const { deps, created, keys, updates, writes, credential } = setup();
    const result = await seedOwner(deps, input);
    assert.deepEqual(result, {
      principal,
      credentialId: "cred-id",
      reused: false,
      imported: [],
    });
    assert.deepEqual(created, [
      {
        id: "anthropic-cred-id",
        name: "anthropic-cred-id",
        value: anthropicKey("x"),
        models: ["model-a"],
      },
    ]);
    assert.equal(credential()?.providerKeyId, "anthropic-cred-id");
    assert.deepEqual(credential()?.fields, { apiKey: anthropicKey("x") });
    assert.deepEqual(updates, [
      {
        id: "vk-phone",
        update: {
          providerKeyIds: ["anthropic-cred-id"],
          allowedModels: ["model-a"],
          isActive: true,
        },
      },
    ]);
    assert.deepEqual(keys, [
      {
        bifrostVirtualKeyId: "vk-phone",
        value: "sk-bf-existing",
        pinnedProviderKeyId: "anthropic-cred-id",
      },
    ]);
    assert.deepEqual(writes, [
      "credential none",
      "bifrost create provider key",
      "credential anthropic-cred-id",
      "bifrost update",
      "virtual key",
    ]);
  });

  test("a rerun reuses the provider key and only re-pins", async () => {
    const { deps, created, updates } = setup();
    await seedOwner(deps, input);
    const again = await seedOwner(deps, {
      ...input,
      anthropicApiKey: anthropicKey("changed"),
    });
    assert.equal(again.reused, true);
    assert.equal(created.length, 1, "no second provider key");
    assert.equal(updates.length, 2);
    assert.deepEqual(updates[1]?.update.providerKeyIds, ["anthropic-cred-id"]);
  });

  test("a provider key rejected by Bifrost stops before the virtual key is touched", async () => {
    const { deps, writes } = setup("createProviderKey");
    await assert.rejects(seedOwner(deps, input), /rejected/);
    assert.ok(!writes.includes("bifrost update"));
    assert.ok(!writes.includes("virtual key"));
  });

  test("a virtual key Bifrost doesn't know fails before it is stored", async () => {
    const { deps, writes } = setup("updateVirtualKey");
    await assert.rejects(seedOwner(deps, input), /no such key/);
    assert.ok(!writes.includes("virtual key"));
    assert.ok(
      writes.includes("bifrost delete anthropic-cred-id"),
      "the provider key created for this run is removed again",
    );
  });

  test("an env reference or a malformed key is refused before anything is written", async () => {
    const { deps, writes } = setup();
    for (const bad of ["env.ANTHROPIC_API_KEY", "sk-ant-short", "not-a-key"]) {
      await assert.rejects(
        seedOwner(deps, { ...input, anthropicApiKey: bad }),
        (e) => e instanceof Error && !e.message.includes(bad),
      );
    }
    assert.deepEqual(writes, []);
  });
});
