import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  readSeedConnectors,
  type ReadValue,
} from "../src/cli/seedConnectors.js";
import { seedOwner, type SeedStore, type SeedTx } from "../src/seed.js";
import type { Principal } from "../src/principals.js";

const readFrom =
  (values: Record<string, string>): ReadValue =>
  (name, { required }) => {
    const value = values[name];
    if (value === undefined && required)
      return Promise.reject(new Error(`${name} is required`));
    return Promise.resolve(value);
  };

describe("readSeedConnectors", () => {
  test("collects what was given and nothing else", async () => {
    assert.deepEqual(await readSeedConnectors(readFrom({})), {});
    assert.deepEqual(
      await readSeedConnectors(
        readFrom({
          SEED_BRAVE_API_KEY: "b",
          SEED_PIRATE_WEATHER_API_KEY: "w",
        }),
      ),
      { brave: { apiKey: "b" }, pirate_weather: { apiKey: "w" } },
    );
  });

  test("Plex needs its URL with the token, and takes the optional fields only when set", async () => {
    assert.deepEqual(
      await readSeedConnectors(
        readFrom({
          SEED_PLEX_TOKEN: "t",
          SEED_PLEX_URL: "https://plex.example.invalid",
          SEED_PLEX_TLS_NAME: "tls.example.invalid",
        }),
      ),
      {
        plex: {
          token: "t",
          url: "https://plex.example.invalid",
          tlsName: "tls.example.invalid",
        },
      },
    );
    await assert.rejects(
      readSeedConnectors(readFrom({ SEED_PLEX_TOKEN: "t" })),
      /SEED_PLEX_URL/,
    );
    // No token: the other Plex values are not even asked for.
    assert.deepEqual(
      await readSeedConnectors(readFrom({ SEED_PLEX_URL: "u" })),
      {},
    );
  });
});

describe("seedOwner connector import", () => {
  const principal: Principal = {
    id: "owner",
    subject: "s",
    displayName: null,
    profileCheckedAt: null,
    createdAt: new Date(),
    lastSeenAt: new Date(),
  };

  function setup() {
    const saved = new Map<string, Record<string, string>>();
    const order: string[] = [];
    const tx = {
      getApiKeyCredential: () => Promise.resolve(undefined),
      saveApiKeyCredential: (
        _p: string,
        connectorId: string,
        fields: Record<string, string>,
      ) => {
        order.push(connectorId);
        saved.set(connectorId, fields);
        return Promise.resolve({
          id: `id-${connectorId}`,
          updatedAt: new Date(),
        });
      },
      saveVirtualKey: () => Promise.resolve(),
    } as unknown as SeedTx;
    const store: SeedStore = { withPrincipalLock: (_id, fn) => fn(tx) };
    const deps = {
      principals: { upsertBySubject: () => Promise.resolve(principal) },
      store,
      bifrost: {
        createProviderKey: () => Promise.resolve(),
        updateVirtualKey: () => Promise.resolve(),
        deleteProviderKey: () => Promise.resolve(),
      } as never,
      defaults: { allowedModels: ["m"] },
    };
    return { deps, saved, order };
  }
  const base = {
    subject: "s",
    anthropicApiKey: "sk-ant-aaaaaaaaaaaaaaaaaaaaaaaa",
    virtualKeyId: "v",
    virtualKeyValue: "vv",
  };

  test("imports each connector as the owner's credential, before anything touches Bifrost, and reports the ids", async () => {
    const { deps, saved, order } = setup();
    const result = await seedOwner(deps, {
      ...base,
      connectors: {
        brave: { apiKey: " b " },
        plex: { token: "t", url: "https://p.example.invalid" },
      },
    });
    assert.deepEqual(result.imported, ["brave", "plex"]);
    assert.deepEqual(saved.get("brave"), { apiKey: "b" });
    assert.deepEqual(order.slice(0, 2), ["brave", "plex"]);
  });

  test("without the Anthropic values only the connectors are imported, and nothing touches Bifrost", async () => {
    const { deps, saved } = setup();
    const result = await seedOwner(
      {
        ...deps,
        bifrost: new Proxy(
          {},
          {
            get: () => () => assert.fail("Bifrost must not be called"),
          },
        ) as never,
      },
      { subject: "s", connectors: { brave: { apiKey: "b" } } },
    );
    assert.equal(result.credentialId, undefined);
    assert.deepEqual(result.imported, ["brave"]);
    assert.deepEqual([...saved.keys()], ["brave"]);
  });

  test("a partial set of Anthropic values is refused", async () => {
    const { deps } = setup();
    await assert.rejects(
      seedOwner(deps, { subject: "s", anthropicApiKey: "a" }),
      /go together/,
    );
  });

  test("a rerun replaces the values", async () => {
    const { deps, saved } = setup();
    await seedOwner(deps, {
      ...base,
      connectors: { brave: { apiKey: "one" } },
    });
    await seedOwner(deps, {
      ...base,
      connectors: { brave: { apiKey: "two" } },
    });
    assert.deepEqual(saved.get("brave"), { apiKey: "two" });
  });

  test("a connector that is not an API key, or has invalid fields, is refused", async () => {
    const { deps } = setup();
    await assert.rejects(
      seedOwner(deps, { ...base, connectors: { constellation: { x: "y" } } }),
      /cannot import constellation/,
    );
    await assert.rejects(
      seedOwner(deps, { ...base, connectors: { brave: {} } }),
      /apiKey/,
    );
  });
});
