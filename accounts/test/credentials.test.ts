import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, mock, test } from "node:test";
import { HttpError } from "@samu/server-kit";
import { captureLogs } from "@samu/server-kit/testing";
import { CredentialService } from "../src/credentials.js";
import { FakeBifrost, FakeCredentialStore } from "./fakes.js";

const ME = "me";
const OTHER = "other";
const THIRD = "third";
const SECRET = "sk-ant-test-secret-value-9876";
/** A well-formed Anthropic key distinguished by its label. */
const anthropicKey = (label: string) => `sk-ant-${label}-0123456789abcdefghij`;

function setup() {
  const events: string[] = [];
  const store = new FakeCredentialStore([
    { id: ME, displayName: "Me" },
    { id: OTHER, displayName: "Other Person" },
    { id: THIRD, displayName: null },
  ]);
  const bifrost = new FakeBifrost(events);
  const failures = Object.assign(bifrost.failures, { repin: false });
  const service = new CredentialService({
    store,
    bifrost,
    virtualKeys: {
      repin: (ids) => {
        events.push(`repin ${[...ids].sort().join(",")}`);
        return failures.repin
          ? Promise.reject(new AggregateError([], "repin"))
          : Promise.resolve();
      },
    },
    allowedModels: ["model-a"],
    upstreamUrls: { CONSTELLATION_MCP_URL: undefined },
  });
  return {
    store,
    service,
    events,
    providerKeys: bifrost.providerKeys,
    updated: bifrost.updatedProviderKeys,
    failures,
  };
}

/** A grant made on the given day of November 2026 (ties in age are resolved by the resolution rules). */
function grant(
  store: FakeCredentialStore,
  credentialId: string,
  granteeId: string | null,
  day = 1,
) {
  store.addGrant(
    credentialId,
    granteeId,
    new Date(`2026-11-0${day}T00:00:00Z`),
  );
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
  logs = captureLogs();
});
afterEach(() => mock.restoreAll());

describe("CredentialService.put", () => {
  test("stores the trimmed fields and answers with status and time only", async () => {
    const { store, service } = setup();
    const result = await service.put(ME, "brave", {
      fields: { apiKey: `  ${SECRET} ` },
    });
    assert.deepEqual(result, {
      connector: "brave",
      status: "own",
      updatedAt: "2026-12-01T11:00:00.000Z",
    });
    assert.deepEqual(store.credentials[0]?.fields, { apiKey: SECRET });
    assert.ok(!JSON.stringify(result).includes(SECRET));
  });

  test("never logs a value", async () => {
    const { service } = setup();
    await service.put(ME, "brave", { fields: { apiKey: SECRET } });
    await service.resolve(ME);
    assert.ok(logs.length > 0);
    assert.ok(!logs.join("\n").includes(SECRET));
    assert.match(logs.join("\n"), /credential_set/);
  });

  test("replaces an existing credential rather than adding another", async () => {
    const { store, service } = setup();
    await service.put(ME, "brave", { fields: { apiKey: "one" } });
    await service.put(ME, "brave", { fields: { apiKey: "two" } });
    assert.equal(store.credentials.length, 1);
    assert.deepEqual(store.credentials[0]?.fields, { apiKey: "two" });
  });

  test("unknown connector is 404, an OAuth connector is 409, invalid fields are 400", async () => {
    const { service } = setup();
    const unknown = await failure(service.put(ME, "nope", { fields: {} }));
    assert.deepEqual(
      [unknown.status, unknown.reason],
      [404, "unknown_connector"],
    );
    const wrong = await failure(
      service.put(ME, "constellation", { fields: { apiKey: "x" } }),
    );
    assert.deepEqual([wrong.status, wrong.reason], [409, "wrong_auth_kind"]);
    const bad = await failure(service.put(ME, "brave", { fields: {} }));
    assert.deepEqual([bad.status, bad.reason], [400, "invalid_fields"]);
    const noFields = await failure(service.put(ME, "brave", {}));
    assert.equal(noFields.reason, "invalid_fields");
  });

  test("a non-Anthropic write touches neither Bifrost nor any virtual key", async () => {
    const { service, events } = setup();
    await service.put(ME, "plex", {
      fields: { token: "t", url: "https://plex.example.invalid" },
    });
    assert.deepEqual(events, []);
  });
});

describe("CredentialService.put for anthropic", () => {
  test("first write creates the provider key with the literal value, then re-pins the owner", async () => {
    const { store, service, events, providerKeys } = setup();
    await service.put(ME, "anthropic", { fields: { apiKey: SECRET } });
    assert.deepEqual(providerKeys, [
      {
        id: "anthropic-cred-1",
        name: "anthropic-cred-1",
        value: SECRET,
        models: ["model-a"],
      },
    ]);
    assert.equal(store.credentials[0]?.providerKeyId, "anthropic-cred-1");
    assert.deepEqual(events, ["create anthropic-cred-1", `repin ${ME}`]);
  });

  test("a later write replaces the value in place and keeps the provider key id", async () => {
    const { store, service, events, updated, providerKeys } = setup();
    await service.put(ME, "anthropic", {
      fields: { apiKey: anthropicKey("first") },
    });
    events.length = 0;
    await service.put(ME, "anthropic", { fields: { apiKey: SECRET } });
    assert.equal(providerKeys.length, 1, "no second provider key");
    assert.deepEqual(updated, [
      {
        id: "anthropic-cred-1",
        name: "anthropic-cred-1",
        value: SECRET,
        models: ["model-a"],
      },
    ]);
    assert.equal(store.credentials[0]?.providerKeyId, "anthropic-cred-1");
    assert.deepEqual(events, ["update anthropic-cred-1", `repin ${ME}`]);
  });

  test("re-pins the owner, explicit grantees, and everyone for a wildcard", async () => {
    const { store, service, events } = setup();
    await service.put(ME, "anthropic", {
      fields: { apiKey: anthropicKey("a") },
    });
    grant(store, "cred-1", OTHER);
    events.length = 0;
    await service.put(ME, "anthropic", {
      fields: { apiKey: anthropicKey("b") },
    });
    assert.deepEqual(events.at(-1), `repin ${[ME, OTHER].sort().join(",")}`);
    grant(store, "cred-1", null);
    events.length = 0;
    await service.put(ME, "anthropic", {
      fields: { apiKey: anthropicKey("c") },
    });
    assert.deepEqual(
      events.at(-1),
      `repin ${[ME, OTHER, THIRD].sort().join(",")}`,
    );
  });

  test("a rejected provider key leaves no credential row and re-pins nobody", async () => {
    const { store, service, events, failures } = setup();
    failures.create = true;
    await assert.rejects(
      service.put(ME, "anthropic", { fields: { apiKey: SECRET } }),
      /bifrost/,
    );
    assert.deepEqual(store.credentials, []);
    assert.ok(!events.some((e) => e.startsWith("repin")));
  });

  test("a failed replace in Bifrost rolls the stored value back", async () => {
    const { store, service, failures } = setup();
    await service.put(ME, "anthropic", {
      fields: { apiKey: anthropicKey("old") },
    });
    failures.update = true;
    await assert.rejects(
      service.put(ME, "anthropic", { fields: { apiKey: anthropicKey("new") } }),
    );
    assert.deepEqual(store.credentials[0]?.fields, {
      apiKey: anthropicKey("old"),
    });
  });

  test("a database failure after the provider key was created deletes that key again", async () => {
    const { store, service, events } = setup();
    let saves = 0;
    const save = store.saveApiKeyCredential.bind(store);
    store.saveApiKeyCredential = (...args) => {
      if (++saves === 2) return Promise.reject(new Error("db down"));
      return save(...args);
    };
    await assert.rejects(
      service.put(ME, "anthropic", { fields: { apiKey: SECRET } }),
      /db down/,
    );
    assert.deepEqual(events, [
      "create anthropic-cred-1",
      "delete anthropic-cred-1",
    ]);
    assert.deepEqual(store.credentials, []);
  });

  test("a failed re-pin is a 502 bifrost_unavailable that doesn't mention the cause", async () => {
    const { service, failures } = setup();
    failures.repin = true;
    const e = await failure(
      service.put(ME, "anthropic", { fields: { apiKey: SECRET } }),
    );
    assert.deepEqual([e.status, e.reason], [502, "bifrost_unavailable"]);
    assert.ok(!e.message.includes(SECRET));
  });
});

describe("CredentialService.remove", () => {
  test("deletes the credential and its grants", async () => {
    const { store, service } = setup();
    await service.put(ME, "brave", { fields: { apiKey: "k" } });
    grant(store, "cred-1", OTHER);
    await service.remove(ME, "brave");
    assert.deepEqual(store.credentials, []);
    assert.deepEqual(store.grants, []);
  });

  test("nothing to delete is 404 no_credential; unknown connector is 404 unknown_connector", async () => {
    const { service } = setup();
    assert.equal(
      (await failure(service.remove(ME, "brave"))).reason,
      "no_credential",
    );
    assert.equal(
      (await failure(service.remove(ME, "nope"))).reason,
      "unknown_connector",
    );
    assert.equal(
      (await failure(service.remove(ME, "constellation"))).reason,
      "no_credential",
    );
  });

  test("anthropic: re-pins affected principals first, then deletes the provider key", async () => {
    const { store, service, events } = setup();
    await service.put(ME, "anthropic", {
      fields: { apiKey: anthropicKey("a") },
    });
    grant(store, "cred-1", OTHER);
    events.length = 0;
    await service.remove(ME, "anthropic");
    assert.deepEqual(events, [
      `repin ${[ME, OTHER].sort().join(",")}`,
      "delete anthropic-cred-1",
    ]);
  });

  test("anthropic: a failed re-pin keeps the provider key and says so in the log", async () => {
    const { service, events, failures } = setup();
    await service.put(ME, "anthropic", {
      fields: { apiKey: anthropicKey("a") },
    });
    events.length = 0;
    failures.repin = true;
    await assert.rejects(service.remove(ME, "anthropic"));
    assert.ok(!events.some((e) => e.startsWith("delete")));
    assert.match(logs.join("\n"), /provider_key_cleanup_incomplete/);
  });
});

describe("CredentialService.listConnectors", () => {
  const statusOf = async (service: CredentialService, who: string) =>
    Object.fromEntries(
      (await service.listConnectors(who)).map((c) => [c.id, c.status]),
    );

  test("with nothing set: api-key connectors are available, Constellation is unavailable without its URL", async () => {
    const { service } = setup();
    assert.deepEqual(await statusOf(service, ME), {
      anthropic: "available",
      brave: "available",
      pirate_weather: "available",
      plex: "available",
      constellation: "unavailable",
    });
  });

  test("Constellation is available once its URL is configured", async () => {
    const { store } = setup();
    const service = new CredentialService({
      store,
      bifrost: {} as never,
      virtualKeys: { repin: () => Promise.resolve() },
      allowedModels: [],
      upstreamUrls: { CONSTELLATION_MCP_URL: "https://c.example.invalid/mcp" },
    });
    assert.equal((await statusOf(service, ME)).constellation, "available");
  });

  test("own, shared with the owner's name, and own beating shared", async () => {
    const { store, service } = setup();
    await service.put(OTHER, "brave", { fields: { apiKey: "k" } });
    await service.put(OTHER, "pirate_weather", { fields: { apiKey: "k" } });
    grant(store, "cred-1", ME);
    grant(store, "cred-2", null);
    await service.put(ME, "pirate_weather", { fields: { apiKey: "mine" } });
    const list = await service.listConnectors(ME);
    const brave = list.find((c) => c.id === "brave");
    assert.equal(brave?.status, "shared");
    assert.deepEqual(brave?.sharedBy, { displayName: "Other Person" });
    assert.equal(brave?.updatedAt, null);
    const weather = list.find((c) => c.id === "pirate_weather");
    assert.equal(weather?.status, "own");
    assert.equal(weather?.sharedBy, null);
    assert.equal(weather?.updatedAt, "2026-12-01T11:00:00.000Z");
  });

  test("a wildcard grant makes a connector shared for everyone, and a third person sees nothing from other grants", async () => {
    const { store, service } = setup();
    await service.put(OTHER, "brave", { fields: { apiKey: "k" } });
    await service.put(OTHER, "plex", {
      fields: { token: "t", url: "https://p.example.invalid" },
    });
    grant(store, "cred-1", null);
    grant(store, "cred-2", ME);
    const third = await statusOf(service, THIRD);
    assert.equal(third.brave, "shared");
    assert.equal(third.plex, "available");
  });

  test("describes the fields and shareability, and never carries a value", async () => {
    const { service } = setup();
    await service.put(ME, "plex", {
      fields: { token: SECRET, url: "https://plex-host.example.invalid" },
    });
    const list = await service.listConnectors(ME);
    const plex = list.find((c) => c.id === "plex");
    assert.equal(plex?.shareable, true);
    assert.deepEqual(
      plex?.fields?.map((f) => f.name),
      ["token", "url", "tlsName", "musicSection"],
    );
    const constellation = list.find((c) => c.id === "constellation");
    assert.equal(constellation?.shareable, false);
    assert.equal(constellation?.fields, undefined);
    const json = JSON.stringify(list);
    assert.ok(!json.includes(SECRET));
    assert.ok(!json.includes("plex-host"));
  });
});

describe("CredentialService.resolve", () => {
  test("returns decrypted fields for MCP api-key connectors the principal resolves, and logs each", async () => {
    const { service } = setup();
    await service.put(ME, "brave", { fields: { apiKey: SECRET } });
    logs.length = 0;
    const { resolved } = await service.resolve(ME);
    assert.deepEqual(resolved, {
      brave: {
        credentialId: "cred-1",
        auth: "api_key",
        fields: { apiKey: SECRET },
      },
    });
    const entries = logs.map((l) => JSON.parse(l) as Record<string, unknown>);
    assert.deepEqual(
      entries
        .filter((e) => e.event === "resolve")
        .map((e) => [e.connector, e.credentialId, e.source, e.principalId]),
      [["brave", "cred-1", "own", ME]],
    );
    assert.ok(!logs.join("").includes(SECRET));
  });

  test("never returns the LLM connector, even when named, and skips OAuth connectors", async () => {
    const { service } = setup();
    await service.put(ME, "anthropic", { fields: { apiKey: SECRET } });
    await service.put(ME, "brave", { fields: { apiKey: "b" } });
    assert.deepEqual(
      Object.keys(
        (await service.resolve(ME, ["anthropic", "constellation"])).resolved,
      ),
      [],
    );
    assert.deepEqual(Object.keys((await service.resolve(ME)).resolved), [
      "brave",
    ]);
  });

  test("a requested list narrows the answer; an unknown id is ignored", async () => {
    const { service } = setup();
    await service.put(ME, "brave", { fields: { apiKey: "b" } });
    await service.put(ME, "pirate_weather", { fields: { apiKey: "w" } });
    assert.deepEqual(
      Object.keys(
        (await service.resolve(ME, ["pirate_weather", "nope"])).resolved,
      ),
      ["pirate_weather"],
    );
    assert.deepEqual((await service.resolve(ME, [])).resolved, {});
  });

  test("follows own, then explicit grant, then wildcard, and reports the source", async () => {
    const { store, service } = setup();
    await service.put(OTHER, "brave", { fields: { apiKey: "owner-key" } });
    grant(store, "cred-1", null, 1);
    assert.deepEqual((await service.resolve(ME)).resolved.brave?.fields, {
      apiKey: "owner-key",
    });
    assert.match(logs.at(-1) ?? "", /"source":"wildcard"/);
    grant(store, "cred-1", ME, 2);
    await service.resolve(ME);
    assert.match(logs.at(-1) ?? "", /"source":"grant"/);
    await service.put(ME, "brave", { fields: { apiKey: "mine" } });
    assert.deepEqual((await service.resolve(ME)).resolved.brave?.fields, {
      apiKey: "mine",
    });
    assert.match(logs.at(-1) ?? "", /"source":"own"/);
  });

  test("a principal with nothing gets an empty answer; deleting the owner's credential removes a shared one", async () => {
    const { store, service } = setup();
    assert.deepEqual((await service.resolve(ME)).resolved, {});
    await service.put(OTHER, "brave", { fields: { apiKey: "k" } });
    grant(store, "cred-1", null);
    assert.ok((await service.resolve(ME)).resolved.brave);
    await service.remove(OTHER, "brave");
    assert.deepEqual((await service.resolve(ME)).resolved, {});
  });
});
